import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { hash } from '../src/server/codec';

const code =
  readFileSync(
    new URL('../plugins/ca11back_contextledger/plugin.js', import.meta.url),
    'utf8',
  ).replaceAll('export ', '') + '\nreport(ctx, record);';
test('public plugin negotiates safe envelope with one manifest and onlymissing objects', () => {
  const calls: string[] = [],
    pieces = new Map<string, string>();
  let manifest: any;
  const record = {
    requestId: 'synthetic',
    request: {
      body: {
        input: [
          {
            role: 'user',
            content: '中文 😀'.repeat(1000),
            encrypted_content: 'omit-synthetic-cipher',
          },
        ],
      },
    },
    response: {
      status: 200,
      truncated: true,
      stream: true,
      events: [
        {
          data: {
            type: 'response.output_text.delta',
            delta: 'visible',
            obfuscation: 'omit-synthetic-stream-padding',
            logprobs: [],
          },
        },
        {
          data: { type: 'response.created', response: { input_transformations: [] } },
        },
      ],
    },
  };
  const original = JSON.stringify(record);
  runInNewContext(code, {
    TextEncoder,
    ctx: {
      format: 'openai_responses',
      model: 'synthetic',
      config: { url: 'http://local/api/ingest', source: 'synthetic', token: 'synthetic-secret' },
      headers: { authorization: 'must-not-upload' },
    },
    record,
    utils: {
      uuid: () => crypto.randomUUID(),
      sha256: hash,
      fetch: (request: any) => {
        calls.push(request.body);
        expect(Buffer.byteLength(request.body)).toBeLessThanOrEqual(1048576);
        const body = JSON.parse(request.body);
        if (body.op === 'manifest') manifest = body;
        else for (const piece of body.objects) pieces.set(piece.hash, piece.data);
        const refs = [
          ...new Set(manifest.recipe.filter((p: any) => p[0] === 'r').map((p: any) => p[1])),
        ];
        const missing = refs.flatMap((h, i) => (pieces.has(h as string) ? [] : [i]));
        return {
          status: missing.length ? 202 : 200,
          body: {
            wire_version: 3,
            upload_id: manifest.upload_id,
            state: missing.length ? 'partial' : 'complete',
            missing,
            missing_count: missing.length,
            envelope_hash: manifest.envelope_hash,
          },
        };
      },
    },
  });
  expect(calls.length).toBe(2);
  expect(JSON.stringify(record)).toBe(original);
  const json = manifest.recipe.map((p: any) => (p[0] === 'l' ? p[1] : pieces.get(p[1]))).join('');
  const envelope = JSON.parse(json);
  expect(envelope.capture.profile).toBe('readable-v1');
  expect(envelope.report.response.truncated).toBe(true);
  expect(envelope.context.config).toBeUndefined();
  expect(envelope.context.headers).toBeUndefined();
  expect(json).not.toContain('synthetic-secret');
  expect(json).not.toContain('omit-synthetic-cipher');
  expect(calls.join('')).not.toContain('omit-synthetic-stream-padding');
  expect(envelope.capture.lifecycle_omissions.obfuscation).toBe(1);
  expect(envelope.report.response.events).toEqual([
    { data: { type: 'response.output_text.delta', delta: 'visible', logprobs: [] } },
    { data: { type: 'response.created', response: { input_transformations: [] } } },
  ]);
  expect(hash(json)).toBe(manifest.envelope_hash);
});
test('public plugin finitebudget leaves explicitpartial, fits allPOSTs and prioritizesresponse', () => {
  const calls: any[] = [];
  let manifest: any;
  const sent: string[] = [];
  const record = {
    request: {
      body: {
        input: Array.from({ length: 2500 }, (_, i) => ({
          role: 'user',
          content: ('shared ' + i + ' ').repeat(160),
        })),
      },
    },
    response: { stream: false, body: { text: 'UNIQUE_RESPONSE_'.repeat(150) } },
  };
  runInNewContext(code, {
    TextEncoder,
    ctx: {
      format: 'openai',
      config: { url: 'http://local', source: 'synthetic', token: 'synthetic' },
    },
    record,
    utils: {
      uuid: () => crypto.randomUUID(),
      sha256: hash,
      fetch: (request: any) => {
        calls.push(request);
        expect(Buffer.byteLength(request.body)).toBeLessThanOrEqual(1048576);
        const body = JSON.parse(request.body);
        if (body.op === 'manifest') manifest = body;
        else sent.push(...body.objects.map((p: any) => p.data));
        const unique = [
          ...new Set(manifest.recipe.filter((p: any) => p[0] === 'r').map((p: any) => p[1])),
        ];
        const missing = [
          ...manifest.priority,
          ...unique.map((_, i) => i).filter((i) => !manifest.priority.includes(i)),
        ];
        return {
          status: 202,
          body: {
            wire_version: 3,
            upload_id: manifest.upload_id,
            state: 'partial',
            missing,
            missing_count: missing.length,
          },
        };
      },
    },
  });
  expect(calls.length).toBe(4);
  expect(sent[0]).toContain('UNIQUE_RESPONSE_');
});
test('plugin reports a bounded failure code while preserving the original exception', () => {
  const mediaType = 'application/vnd.contextledger.report-failure+json';
  const diagnostics: unknown[] = [],
    debug: string[] = [],
    uploads: string[] = [];
  const secret = 'synthetic-private-body';
  let reply: () => unknown = () => ({ status: 507 });
  const sandbox: any = {
    TextEncoder,
    ctx: { config: { url: 'http://local', source: 'synthetic', token: 'synthetic' } },
    record: { request: { body: secret } },
    console: { log: (value: string) => debug.push(value) },
    utils: {
      uuid: () => crypto.randomUUID(),
      sha256: hash,
      fetch: (request: { headers: Record<string, string>; body: string }) => {
        if (request.headers['Content-Type'] === mediaType) {
          diagnostics.push(JSON.parse(request.body));
          throw new Error('diagnostic unavailable');
        }
        uploads.push(request.body);
        return reply();
      },
    },
  };
  expect(() => runInNewContext(code, sandbox)).toThrow('contextledger_upload_failed');
  reply = () => ({ status: 200, body: { state: 'complete' } });
  expect(() => runInNewContext(code, sandbox)).toThrow('contextledger_invalid_ack');
  reply = () => {
    throw new Error(secret);
  };
  expect(() => runInNewContext(code, sandbox)).toThrow(secret);
  let nested: any = {};
  sandbox.record = { request: { body: nested } };
  for (let i = 0; i < 100; i++) nested = nested.next = {};
  expect(() => runInNewContext(code, sandbox)).toThrow('contextledger_profile_budget');
  expect(uploads).toHaveLength(3);
  expect(diagnostics).toEqual([
    { phase: 'upload', code: 'http_status', status: 507 },
    { phase: 'ack', code: 'invalid_ack' },
    { phase: 'upload', code: 'fetch_failed' },
    { phase: 'prepare', code: 'profile_budget' },
  ]);
  expect(debug).toEqual(
    diagnostics.map((entry) => `contextledger_report_failed ${JSON.stringify(entry)}`),
  );
  expect(JSON.stringify(diagnostics)).not.toContain(secret);
});

test('a failure on the fourth upload uses only the gateway debug diagnostic', () => {
  let manifest: { upload_id: string };
  let calls = 0;
  const debug: string[] = [];
  const sandbox = {
    TextEncoder,
    ctx: { config: { url: 'http://local', source: 'synthetic', token: 'synthetic' } },
    record: { request: { body: 'fixture '.repeat(2048) } },
    console: { log: (value: string) => debug.push(value) },
    utils: {
      uuid: () => crypto.randomUUID(),
      sha256: hash,
      fetch: ({ body }: { body: string }) => {
        if (++calls === 1) manifest = JSON.parse(body);
        if (calls === 4) return { status: 200, body: 'invalid json' };
        return {
          status: 202,
          body: {
            state: 'partial',
            wire_version: 3,
            upload_id: manifest.upload_id,
            missing_count: 1,
            missing: [0],
          },
        };
      },
    },
  };
  expect(() => runInNewContext(code, sandbox)).toThrow();
  expect(calls).toBe(4);
  expect(debug).toEqual(['contextledger_report_failed {"phase":"ack","code":"invalid_ack"}']);
});

test('embedding reporting returns before reading evidence, preparing or sending transfer', () => {
  let used = false;
  const fail = () => {
    used = true;
    throw new Error('embedding must not touch reporting');
  };
  runInNewContext(code, {
    ctx: { format: 'embedding' },
    record: new Proxy({}, { get: fail }),
    utils: { uuid: fail, sha256: fail, fetch: fail },
  });
  expect(used).toBe(false);
});

type ReportIdentity = { user?: { id: unknown }; token?: { id: unknown } };

const reportFilterCases: [string, Record<string, unknown>, ReportIdentity, boolean][] = [
  ['legacy config', {}, {}, true],
  [
    'off with saved lists',
    { reportFilterMode: 'off', reportUserIds: ['17'], reportTokenIds: ['208'] },
    { user: { id: 17 }, token: { id: 208 } },
    true,
  ],
  ['empty allowlist', { reportFilterMode: 'allowlist', reportUserIds: [] }, {}, false],
  ['empty denylist', { reportFilterMode: 'denylist', reportTokenIds: [] }, {}, true],
  [
    'allowlisted user with another key',
    { reportFilterMode: 'allowlist', reportUserIds: ['17'], reportTokenIds: ['208'] },
    { user: { id: 17 }, token: { id: 209 } },
    true,
  ],
  [
    'allowlisted user without a key',
    { reportFilterMode: 'allowlist', reportUserIds: ['17'] },
    { user: { id: 17 } },
    true,
  ],
  [
    'independently allowlisted key owned by another user',
    { reportFilterMode: 'allowlist', reportUserIds: ['17'], reportTokenIds: ['208', '208'] },
    { user: { id: 18 }, token: { id: 208 } },
    true,
  ],
  [
    'allowlisted key after removing its owner from the list',
    { reportFilterMode: 'allowlist', reportTokenIds: ['208'] },
    { user: { id: 17 }, token: { id: 208 } },
    true,
  ],
  [
    'unlisted key after removing its owner from the list',
    { reportFilterMode: 'allowlist', reportTokenIds: ['208'] },
    { user: { id: 17 }, token: { id: 209 } },
    false,
  ],
  [
    'allowlist with swapped ID types',
    { reportFilterMode: 'allowlist', reportUserIds: ['17'], reportTokenIds: ['208'] },
    { user: { id: 208 }, token: { id: 17 } },
    false,
  ],
  [
    'allowlist with IDs found only in the request body',
    { reportFilterMode: 'allowlist', reportUserIds: ['17'], reportTokenIds: ['208'] },
    { user: { id: 0 }, token: { id: 0 } },
    false,
  ],
  [
    'allowlist with a string ID and an unsafe integer ID',
    { reportFilterMode: 'allowlist', reportUserIds: ['17'], reportTokenIds: ['9007199254740992'] },
    { user: { id: '17' }, token: { id: 9007199254740992 } },
    false,
  ],
  [
    'denylisted user with another key',
    { reportFilterMode: 'denylist', reportUserIds: ['17'], reportTokenIds: ['208'] },
    { user: { id: 17 }, token: { id: 209 } },
    false,
  ],
  [
    'denylisted key owned by another user',
    { reportFilterMode: 'denylist', reportUserIds: ['17'], reportTokenIds: ['208'] },
    { user: { id: 18 }, token: { id: 208 } },
    false,
  ],
  [
    'denylist with no matching ID',
    { reportFilterMode: 'denylist', reportUserIds: ['17'], reportTokenIds: ['208'] },
    { user: { id: 0 } },
    true,
  ],
  ['unknown mode', { reportFilterMode: 'unexpected' }, {}, false],
  ['malformed denylist shape', { reportFilterMode: 'denylist', reportUserIds: '17' }, {}, false],
  [
    'malformed denylist entry',
    { reportFilterMode: 'denylist', reportTokenIds: ['208', 209] },
    {},
    false,
  ],
  [
    'allowlist with a malformed entry after an entry that matches',
    { reportFilterMode: 'allowlist', reportUserIds: ['17', '0'] },
    { user: { id: 17 } },
    false,
  ],
  [
    'allowlist with a malformed second list despite a user match',
    { reportFilterMode: 'allowlist', reportUserIds: ['17'], reportTokenIds: [' 208'] },
    { user: { id: 17 } },
    false,
  ],
];

test.each(reportFilterCases)('reporting scope handles %s', (_name, policy, identity, sends) => {
  const calls = { request: 0, uuid: 0, hash: 0, fetch: 0, log: 0 };
  runInNewContext(code, {
    TextEncoder,
    ctx: {
      format: 'openai',
      config: { url: 'http://local', source: 'synthetic', token: 'synthetic', ...policy },
    },
    record: {
      ...identity,
      get request() {
        calls.request++;
        return { body: { user: { id: 17 }, token: { id: 208 } } };
      },
    },
    console: { log: () => calls.log++ },
    utils: {
      uuid: () => {
        calls.uuid++;
        return crypto.randomUUID();
      },
      sha256: (value: string) => {
        calls.hash++;
        return hash(value);
      },
      fetch: ({ headers, body }: { headers: Record<string, string>; body: string }) => {
        calls.fetch++;
        expect(headers['Content-Type']).toBe('application/json');
        const manifest = JSON.parse(body);
        expect(manifest.op).toBe('manifest');
        expect(manifest.wire_version).toBe(3);
        return {
          status: 200,
          body: {
            wire_version: 3,
            upload_id: manifest.upload_id,
            state: 'complete',
            missing_count: 0,
            envelope_hash: manifest.envelope_hash,
          },
        };
      },
    },
  });
  if (sends) {
    expect(calls.uuid).toBe(1);
    expect(calls.hash).toBeGreaterThan(0);
    expect(calls.fetch).toBe(1);
    expect(calls.log).toBe(0);
  } else {
    expect(calls).toEqual({ request: 0, uuid: 0, hash: 0, fetch: 0, log: 0 });
  }
});

test('Codex prewarm acknowledgements share the same filter at upload and historical read time', async () => {
  const { isCodexPrewarm } = await import('../src/server/codex-prewarm');
  const declaration = (kind: string) => ({
    'x-codex-turn-metadata': JSON.stringify({ thread_id: 'thread', request_kind: kind }),
  });
  const body = { input: [], client_metadata: declaration('prewarm') };
  const completed = { id: 'warm', status: 'completed', output: [], usage: { output_tokens: 0 } };
  const response = { status: 200, truncated: false, stream: true, body: completed };
  const event = (type: string, value: object) => ({ event: type, data: { type, ...value } });
  const raw = {
    ...response,
    body: undefined,
    events: [
      event('response.created', { response: { ...completed, status: 'in_progress' } }),
      event('codex.rate_limits', {}),
      event('response.completed', { response: completed }),
    ],
  };
  const cases: [string, object, object, boolean, string?][] = [
    ['snapshot without generate', body, { response, cost: { quota: 1 } }, true],
    ['unprojected stream', body, { response: raw }, true],
    [
      'prewarm with original inputs',
      { ...body, input: ['history'], generate: false },
      { response },
      true,
    ],
    [
      'warm reusing caller turn',
      { ...body, generate: false, client_metadata: declaration('turn') },
      { response },
      true,
    ],
    [
      'normal empty continuation',
      { input: [], previous_response_id: 'warm', client_metadata: declaration('turn') },
      { response },
      false,
    ],
    ['different frame type', { ...body, type: 'response.append' }, { response }, false],
    ['explicit generation', { ...body, generate: true }, { response }, false],
    [
      'real output',
      body,
      { response: { ...response, body: { ...completed, output: [{}] } } },
      false,
    ],
    ['positive completion usage', body, { response, usage: { completionTokens: 1 } }, false],
    ['truncated', body, { response: { ...response, truncated: true } }, false],
    ['failed', body, { response, error: { code: 401 } }, false],
    [
      'stray event',
      body,
      {
        response: { ...response, events: [event('response.output_text.delta', { delta: 'kept' })] },
      },
      false,
    ],
    ['invalid metadata', { ...body, client_metadata: {} }, { response }, false],
    ['no completion proof', body, { response: { ...response, body: undefined } }, false],
    ['other protocol', body, { response }, false, 'claude'],
  ];
  for (const [label, request, rest, skip, format = 'openai_responses'] of cases) {
    const context = { format, config: { source: 'source', url: 'http://local', token: 'token' } };
    const report = JSON.parse(JSON.stringify({ request: { body: request }, ...rest }));
    expect(
      isCodexPrewarm({ version: 2, upload_id: 'test', source: 'source', context, report }),
      label,
    ).toBe(skip);
    const calls: string[] = [];
    runInNewContext(code, {
      TextEncoder,
      ctx: context,
      record: report,
      utils: {
        uuid: () => {
          calls.push('uuid');
          return 'test';
        },
        sha256: (value: string) => {
          calls.push('hash');
          return hash(value);
        },
        fetch: ({ body }: { body: string }) => {
          calls.push('fetch');
          const manifest = JSON.parse(body);
          return { status: 200, body: { ...manifest, state: 'complete', missing_count: 0 } };
        },
      },
    });
    if (skip) expect(calls, label).toEqual([]);
    else expect(calls, label).toContain('fetch');
  }
});

function reportEntry(path: string, format: string, reportCategories?: string, record: object = {}) {
  let context: Record<string, unknown> | undefined;
  runInNewContext(code, {
    TextEncoder,
    ctx: {
      path,
      format,
      config: { source: 'synthetic', url: 'http://local', token: 'test', reportCategories },
    },
    record,
    utils: {
      uuid: () => 'test',
      sha256: hash,
      fetch: ({ body }: { body: string }) => {
        const manifest = JSON.parse(body);
        context = JSON.parse(manifest.recipe.map((part: string[]) => part[1]).join('')).context;
        return { status: 200, body: { ...manifest, state: 'complete', missing_count: 0 } };
      },
    },
  });
  return context;
}

test('conversation scope selects client routes before reading bodies and never uploads paths', () => {
  for (const [path, entry] of [
    ['/v1/messages', 'claude'],
    ['/v1/chat/completions', 'openai'],
    ['/v1/responses', 'openai_responses'],
    ['/v1/responses/compact', 'openai_responses_compaction'],
    ['/v1/alpha/search', 'openai_alpha_search'],
    ['/v1/tools/search', 'deepseek_tools'],
    ['/v1/tools/fetch', 'deepseek_tools'],
    ['/v1beta/models/private:generateContent', 'gemini'],
    ['/v1/models/private:streamGenerateContent', 'gemini'],
  ] as const) {
    expect(reportEntry(path, 'openai', 'conversation', { error: { message: 'retry' } })).toEqual({
      entry,
      format: 'openai',
    });
  }
  const unreadable = {
    get request() {
      throw new Error('filtered body accessed');
    },
  };
  for (const path of [
    '/v1/audio/speech',
    '/v1/images/generations',
    '/v1/rerank',
    '/v1/moderations',
    '/v1/realtime',
    '/v1/videos',
    '/mj/submit/imagine',
    '/v1beta/models/private:embedContent',
    '/private/new',
    '',
  ]) {
    expect(reportEntry(path, 'openai', 'conversation', unreadable)).toBeUndefined();
  }
  expect(reportEntry('/v1/responses', 'openai', 'conversation', { task: {} })).toBeUndefined();
  expect(reportEntry('/private/new', 'openai')).toEqual({ format: 'openai', entry: 'other' });
  expect(reportEntry('/v1/images/generations', 'openai', 'all')).toEqual({
    format: 'openai',
    entry: 'openai_image',
  });
  expect(reportEntry('/v1/responses', 'openai', 'typo', unreadable)).toBeUndefined();
});

test('Codex prewarm suppression follows the entry even across upstream conversion', () => {
  const record = {
    request: {
      body: {
        input: [],
        client_metadata: {
          'x-codex-turn-metadata': JSON.stringify({ thread_id: 't', request_kind: 'prewarm' }),
        },
      },
    },
    response: {
      status: 200,
      stream: false,
      truncated: false,
      body: { status: 'completed', output: [] },
    },
  };
  expect(reportEntry('/v1/responses', 'claude', 'conversation', record)).toBeUndefined();
  expect(
    reportEntry('/v1/chat/completions', 'openai_responses', 'conversation', record)?.entry,
  ).toBe('openai');
});
