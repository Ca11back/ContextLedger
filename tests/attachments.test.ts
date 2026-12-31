import { expect, spyOn, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import type { Envelope } from '../src/contracts';
import { downloadImage, fileLimit, parseHosts } from '../src/server/attachment-download';
import {
  alignAttachments,
  attachmentExcerpt,
  conversationAttachments,
  messageAttachments,
} from '../src/server/attachment-reader';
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
test.each([
  { batches: 1, reason: 'attachment_inbox_bytes' },
  { batches: 128, reason: 'attachment_inbox_batches' },
])(
  'attachment pressure logs bytes read and inbox occupancy for $reason',
  async ({ batches, reason }) => {
    const s = store();
    const { batch } = capture([input]);
    batch.items[0]!.data = `data:image/png;base64,${png.toString('base64')}`;
    const size = Buffer.byteLength(JSON.stringify(batch));
    if (batches === 1) s.config.maxStorageBytes = 4 * size;
    for (let i = 0; i < batches; i++)
      expect((await post(s, { ...batch, id: crypto.randomUUID() })).status).toBe(202);
    const log = spyOn(console, 'info').mockImplementation(() => {});
    try {
      const response = await post(s, batch);
      expect(response.status).toBe(507);
      expect(await response.json()).toEqual({ error: 'storage_pressure' });
      expect(JSON.parse(String(log.mock.calls.at(-1)?.[0]))).toEqual({
        event: 'ingest_outcome',
        status: 507,
        code: 'storage_pressure',
        reason,
        pending_batches: batches,
        pending_bytes: size * batches,
        received_bytes: size,
        duration_ms: expect.any(Number),
      });
    } finally {
      log.mockRestore();
    }
  },
);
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

function reported(
  env: Envelope,
  entry: string,
  body: object,
  paths: string[],
  mimeType = 'image/png',
) {
  env.context.entry = entry;
  env.context.format = entry;
  env.report.request = {
    body,
    media: paths.map((path, index) => ({ index, path, mimeType, bytes: png.length })),
  };
  env.report.response = { status: 200, body: {} };
  return env;
}
const placeholder = '[media:0]';
const imagePart = { type: 'input_image', image_url: placeholder };

test('raw positions survive instructions, tool expansion, Claude blocks and merged Gemini text', () => {
  for (const [entry, body, path, index] of [
    [
      'openai_responses',
      { instructions: 'system', input: [{ role: 'user', content: [imagePart] }] },
      '/input/0/content/0/image_url',
      1,
    ],
    [
      'openai',
      {
        messages: [
          { role: 'assistant', content: 'tools', tool_calls: [{}, {}] },
          { role: 'user', content: [{ type: 'image_url', image_url: { url: placeholder } }] },
        ],
      },
      '/messages/1/content/0/image_url/url',
      3,
    ],
    [
      'claude',
      {
        system: 'test',
        messages: [
          {
            role: 'user',
            content: [
              { type: 'text', text: 'abc' },
              { type: 'image', source: { data: placeholder } },
            ],
          },
        ],
      },
      '/messages/0/content/1/source/data',
      2,
    ],
    [
      'gemini',
      {
        contents: [
          {
            role: 'user',
            parts: [
              { text: 'a' },
              { text: 'b' },
              { inlineData: { mimeType: 'image/png', data: placeholder } },
            ],
          },
        ],
      },
      '/contents/0/parts/2/inlineData/data',
      1,
    ],
  ] as const) {
    const env = reported(capture([]).env, entry, body, [path]);
    const att = {
      direction: 'input',
      origin: 'egress',
      ordinal: 0,
      path,
      name: '',
      mime: 'image/webp',
      size: 8,
    } as const;
    const result = alignAttachments(env, [att]);
    expect(result?.changed.has(path)).toBeTrue();
    if (entry === 'claude') expect(result?.messages[index]?.mediaCaption).toBe('abc');
    if (entry === 'gemini') expect(result?.messages[index]?.mediaCaption).toBe('ab');
    expect(path.startsWith(result?.messages[index]?.mediaPointer + '/')).toBeTrue();
    expect(alignAttachments(env, [{ ...att, path: '/another' }])).toBeUndefined();
    expect(alignAttachments(env, [att, att])).toBeUndefined();
  }
});

test('omitted media needs an exact retained suffix, including the original placeholder numbers', () => {
  const paths = Array.from({ length: 66 }, (_, i) => `/input/0/content/${i}/image_url`);
  const body = {
    input: [
      { role: 'user', content: paths.map((_, i) => ({ ...imagePart, image_url: `[media:${i}]` })) },
    ],
  };
  const env = reported(capture([]).env, 'openai_responses', body, paths);
  const items = paths.slice(2).map(
    (path, i) =>
      ({
        direction: 'input',
        origin: 'egress',
        ordinal: i,
        path,
        name: '',
        mime: 'image/png',
      }) as const,
  );
  const omitted = {
    direction: 'input',
    origin: 'egress',
    ordinal: 64,
    reason: 'budget',
    name: '',
    mime: '',
  } as const;
  expect(alignAttachments(env, items)).toBeUndefined();
  expect(alignAttachments(env, [...items, omitted])?.inputs.length).toBe(64);
  body.input[0]!.content[5]!.image_url = '[media:1]';
  expect(alignAttachments(env, [...items, omitted])).toBeUndefined();
});

test('JPEG MIME aliases do not create a false changed marker', () => {
  const path = '/input/0/content/0/image_url';
  const env = reported(
    capture([]).env,
    'openai_responses',
    {
      input: [
        { type: 'message', role: 'user', content: [{ ...imagePart, image_url: '[media:0]' }] },
      ],
    },
    [path],
    'image/jpeg',
  );
  const result = alignAttachments(env, [
    {
      direction: 'input',
      origin: 'egress',
      ordinal: 0,
      path,
      name: '',
      mime: 'image/jpg',
      size: png.length,
    },
  ]);
  expect(result?.changed.size).toBe(0);
});

async function withMedia(
  s: Ledger,
  turn: string,
  thread: string,
  send: boolean,
  images: Buffer[],
  options: {
    instructions?: boolean;
    wrong?: boolean;
    partial?: boolean;
    messageId?: string;
    kind?: 'turn' | 'compaction';
    duplicate?: boolean;
    history?: boolean;
  } = {},
) {
  const paths = images.map((_, i) => `/input/0/content/${i + 1}/image_url`);
  const { env, batch } = capture(
    send
      ? images.map((bytes, i) => ({
          ...input,
          ref: `[media:${i}]`,
          size: bytes.length,
          path: options.wrong ? '/messages/0' : paths[i],
        }))
      : [],
    { compressImages: false },
  );
  if (send) {
    for (const [i, bytes] of images.entries())
      batch.items[i]!.data =
        'data:image/png;base64,' + (options.partial && i === 1 ? '?' : bytes.toString('base64'));
    expect((await post(s, batch)).status).toBe(202);
  }
  reported(
    env,
    'openai_responses',
    {
      previous_response_id:
        options.history || options.kind === 'compaction' ? undefined : 'prev-' + turn,
      instructions: options.instructions ? 'system' : undefined,
      client_metadata: {
        'x-codex-turn-metadata': JSON.stringify({
          turn_id: turn,
          thread_id: thread,
          ...(options.kind === 'compaction' ? { request_kind: 'compaction' } : {}),
        }),
      },
      input: [
        ...Array.from({ length: options.duplicate ? 2 : 1 }, () => ({
          type: 'message',
          id: options.messageId ?? 'abc',
          role: 'user',
          content: [
            { type: 'input_text', text: '检查图片' },
            ...images.map((_, i) => ({ ...imagePart, image_url: `[media:${i}]` })),
          ],
        })),
        ...(options.history
          ? [
              {
                type: 'message',
                role: 'assistant',
                content: [{ type: 'output_text', text: '收到' }],
              },
              { type: 'message', role: 'user', id: 'next', content: '继续' },
            ]
          : []),
      ],
    },
    paths,
  );
  env.report.response = {
    status: 200,
    body: {
      status: 'completed',
      output: [
        { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '收到' }] },
      ],
    },
  };
  return save(s, env);
}

test('later evidence uses a single verified request within this conversation, even after reindexing', async () => {
  const s = store();
  await withMedia(s, '1', 'thread', false, [png], { instructions: true });
  await withMedia(s, '2', 'thread', true, [png], { wrong: true });
  await withMedia(s, '3', 'other', true, [png]);
  expect((await messageAttachments(s, 1, 1)).items).toHaveLength(0);
  await withMedia(s, '4', 'thread', true, [png]);
  const other = Buffer.from(await new Bun.Image(png).resize(2, 2).png().bytes());
  await withMedia(s, '5', 'thread', true, [other]);
  const fallback = await messageAttachments(s, 1, 1);
  expect(fallback.recordId).toBe(4);
  expect(fallback.laterTurn).toBe(3);
  expect(fallback.items.map((a) => a.originalHash)).toEqual([hash(png)]);
  const own = await messageAttachments(s, 5, 0);
  expect(own.laterTurn).toBeUndefined();
  expect(own.items[0]?.originalHash).toBe(hash(other));
  expect((await attachmentExcerpt(s, 4, 0)).text).toBe('检查图片');
  expect((await attachmentExcerpt(s, 2, 0)).text).toBe('');
  const gallery = await conversationAttachments(s, 1, 0, null);
  expect(gallery.entries.map((e) => e.count)).toEqual([1, 2]);
  expect(
    (await conversationAttachments(s, 1, 0, hash(png))).entries.map((e) => e.recordId),
  ).toEqual([4, 2]);
  const thumb = await serveAttachment(s.db, 4, 0, 'thumb');
  expect(thumb.headers.get('content-type')).toBe('image/webp');
  expect((await new Bun.Image(await thumb.bytes()).metadata()).width).toBe(1);
});

test('a full-history continuation can supply an image without indexing the old prompt again', async () => {
  const s = store();
  await withMedia(s, '1', 'history', false, [png], { instructions: true });
  await withMedia(s, '2', 'history', true, [png], { history: true });
  expect(
    await s.db
      .query("SELECT message_index FROM interaction_messages WHERE request_id=2 AND side='input'")
      .values(),
  ).toEqual([[2]]);
  expect(await messageAttachments(s, 1, 1)).toMatchObject({
    recordId: 2,
    laterRequestKind: 'turn',
    items: [{ originalHash: hash(png) }],
  });
});

test('a compaction replay is resolved by its own index and is excluded from message indexing', async () => {
  const s = store();
  await withMedia(s, '1', 'compact', false, [png], { instructions: true });
  await withMedia(s, '2', 'compact', true, [png], { kind: 'compaction' });
  expect(
    await s.db.query('SELECT count(*) FROM interaction_messages WHERE request_id=2').values(),
  ).toEqual([[0]]);
  const result = await messageAttachments(s, 1, 1);
  expect(result.recordId).toBe(2);
  expect(result.laterRequestKind).toBe('compaction');
  expect(result.items).toHaveLength(1);
});

test('fallback ignores empty keys and ambiguous replay keys', async () => {
  const noKey = store();
  await withMedia(noKey, '1', 'no-key', false, [png], { instructions: true, messageId: '' });
  await withMedia(noKey, '2', 'no-key', true, [png], { messageId: '' });
  expect((await messageAttachments(noKey, 1, 1)).items).toHaveLength(0);

  const duplicate = store();
  await withMedia(duplicate, '1', 'duplicate', false, [png], { instructions: true });
  await withMedia(duplicate, '2', 'duplicate', true, [png], { duplicate: true });
  expect((await messageAttachments(duplicate, 1, 1)).items).toHaveLength(0);
});

test('newer unrelated images do not displace the nearest compaction candidate', async () => {
  const s = store();
  await withMedia(s, '1', 'bounded', false, [png], { instructions: true });
  await withMedia(s, '2', 'bounded', true, [png], { kind: 'compaction' });
  for (let i = 3; i <= 6; i++)
    await withMedia(s, String(i), 'bounded', true, [png], { messageId: 'different-' + i });
  const result = await messageAttachments(s, 1, 1);
  expect(result.recordId).toBe(2);
  expect(result.laterRequestKind).toBe('compaction');
});

test('gallery retains compaction evidence without changing normal counts or representatives', async () => {
  const s = store();
  const other = Buffer.from(await new Bun.Image(png).resize(2, 2).png().bytes());
  await withMedia(s, '1', 'gallery', true, [png]);
  await withMedia(s, '2', 'gallery', true, [png, other], { kind: 'compaction' });
  const gallery = await conversationAttachments(s, 1, 0, null);
  expect(gallery.entries).toMatchObject([
    {
      recordId: 2,
      compaction: true,
      compactions: 1,
      count: 0,
      firstTurn: null,
      lastTurn: null,
      item: { originalHash: hash(other) },
    },
    {
      recordId: 1,
      compaction: false,
      compactions: 1,
      count: 1,
      firstTurn: 1,
      lastTurn: 1,
      item: { originalHash: hash(png) },
    },
  ]);
  const sources = await conversationAttachments(s, 1, 0, hash(png));
  expect(sources.entries.map((e) => [e.turn, e.compaction])).toEqual([
    [2, true],
    [1, false],
  ]);
});

test('same image in two user messages renders twice but the archive groups all positions', async () => {
  const s = store();
  await withMedia(s, '1', 'one', true, [png, png]);
  await withMedia(s, '2', 'one', true, [png], { messageId: 'new' });
  expect((await messageAttachments(s, 1, 0)).items.length).toBe(2);
  expect((await messageAttachments(s, 2, 0)).items.length).toBe(1);
  const { entries } = await conversationAttachments(s, 1, 0, null);
  expect(entries).toHaveLength(1);
  expect(entries[0]).toMatchObject({
    count: 2,
    input: true,
    output: false,
    firstTurn: 1,
    lastTurn: 2,
  });
  expect((await conversationAttachments(s, 1, 0, hash(png))).entries.length).toBe(3);
});

test('a partial archive never borrows the missing image from a later request', async () => {
  const s = store();
  await withMedia(s, '1', 'one', true, [png, png], { partial: true });
  await withMedia(s, '2', 'one', true, [png, png]);
  const first = await messageAttachments(s, 1, 0);
  expect(first.items).toHaveLength(1);
  expect(first.incomplete).toBeTrue();
  expect(first.laterTurn).toBeUndefined();
  expect((await messageAttachments(s, 2, 0)).items).toHaveLength(2);
});

test('generated images are paged separately from the prompt and retain their direction', async () => {
  const s = store();
  const { env } = capture([], { compressImages: false });
  reported(env, 'openai_responses', { input: [{ role: 'user', content: 'draw' }] }, []);
  const output = [];
  for (let i = 2; i < 19; i++) {
    const bytes = await new Bun.Image(png).resize(i, i).png().bytes();
    output.push({
      type: 'image_generation_call',
      status: 'completed',
      result: Buffer.from(bytes).toString('base64'),
    });
  }
  env.report.response = { status: 200, body: { status: 'completed', output } };
  await save(s, env);
  const first = await conversationAttachments(s, 1, 0, null);
  expect(first.entries).toHaveLength(16);
  expect(first.entries.every((e) => e.output && !e.input)).toBeTrue();
  expect(first.next).toBe(16);
  const last = await conversationAttachments(s, 1, first.next!, null);
  expect(last.entries).toHaveLength(1);
  expect(last.next).toBeNull();
  expect(new Set([...first.entries, ...last.entries].map((e) => e.item.originalHash)).size).toBe(
    17,
  );
  expect((await messageAttachments(s, 1, 0)).items).toHaveLength(0);
});
