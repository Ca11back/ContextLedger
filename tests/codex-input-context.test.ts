import { expect, test } from 'bun:test';
import type { Envelope } from '../src/contracts';
import type { Config } from '../src/server/config';
import { SCHEMA_VERSION } from '../src/server/linking';
import { normalizeEnvelope } from '../src/server/normalize';
import { Ledger } from './support/postgres';

const environment = '<environment_context><cwd>/synthetic</cwd></environment_context>';
const agents = '# AGENTS.md instructions for /synthetic\n\nUse the project conventions.';
const environmentKind = 'environments.environment_context';
const agentsKind = 'agents_md.instructions';
const clientTimeKind = 'additional_content.codex_apps_client_time_context';
const text = (text: string) => ({ type: 'input_text', text });
const tagged = (role: string, kinds: string[], content: unknown[]) => ({
  type: 'message',
  role,
  content,
  internal_chat_message_metadata_passthrough: { content_item_kinds: kinds },
});
const user = (value: string) => tagged('user', ['user.text'], [text(value)]);
const contextualEnvironment = tagged('user', [environmentKind], [text(environment)]);
const projectContext = tagged(
  'user',
  [agentsKind, environmentKind],
  [text(agents), text(environment)],
);
const clientTime = tagged('developer', [clientTimeKind], [text('Synthetic client timestamp')]);

function fixture(input: unknown[], options: { codex?: boolean; partial?: boolean } = {}): Envelope {
  const { codex = true, partial = false } = options;
  return {
    version: 2,
    source: 'synthetic',
    upload_id: crypto.randomUUID(),
    context: { format: 'openai_responses' },
    report: {
      user: { id: 1 },
      token: { id: 1 },
      request: {
        body: {
          input,
          ...(codex && {
            client_metadata: {
              'x-codex-turn-metadata': JSON.stringify({ thread_id: 'test', turn_id: 'turn' }),
            },
          }),
        },
      },
      response: {
        status: 200,
        ...(!partial && {
          body: {
            id: crypto.randomUUID(),
            status: 'completed',
            output: [{ role: 'assistant', content: 'Synthetic answer' }],
          },
        }),
      },
    },
  };
}

function config(database: string): Config {
  return {
    database,
    source: 'synthetic',
    maxStorageBytes: 32_000_000,
    reserveBytes: 256_000,
    maxBodyBytes: 1_048_576,
    adminUser: 'admin',
    adminPassword: 'synthetic-admin-password',
    ingestToken: 'synthetic-ingest-token-12345678',
    maintenanceMs: 30_000,
  };
}

function contextRows(ledger: Ledger, id: number) {
  return ledger.db
    .query(`SELECT prompt_index,message_index,part_index,kind FROM interaction_input_context
      WHERE request_id=? ORDER BY prompt_index,message_index,part_index`)
    .values(id);
}

test('verified Codex source positions keep mixed human content, media and identity intact', () => {
  const input = [
    clientTime,
    projectContext,
    tagged(
      'user',
      [environmentKind, 'user.text', 'user.image', 'unknown', agentsKind],
      [
        text(environment),
        text('Human question'),
        { type: 'input_image', image_url: 'https://example.test/picture.png' },
        text('Unclassified user text'),
        text(agents),
      ],
    ),
    user(environment),
    tagged('user', [environmentKind, 'user.text'], [text(environment)]),
    tagged('user', [environmentKind], [{ type: 'unexpected', text: 'Unknown wire payload' }]),
    tagged('developer', ['model.instructions'], [text('Synthetic configuration')]),
    { role: 'developer', name: 'generic.turn_aborted', content: 'Arbitrary name' },
    tagged('developer', ['generic.turn_aborted'], [text('Synthetic interruption')]),
  ];
  const recognized = normalizeEnvelope(fixture(input));
  const ordinary = normalizeEnvelope(fixture(input, { codex: false }));
  expect(recognized.inputCount).toBe(ordinary.inputCount);
  expect(recognized.inputPrefixes).toEqual(ordinary.inputPrefixes);
  expect(recognized.evidenceChain).toBe(ordinary.evidenceChain);
  expect(recognized.input.map((item) => item.kind)).toEqual([
    'context',
    'context',
    'user',
    'user',
    'user',
    'user',
    'context',
    'system',
    'system',
  ]);
  const mixed = recognized.input[2]!;
  expect(mixed.parts).toEqual(ordinary.input[2]!.parts);
  expect(mixed.media).toEqual({ label: '图片' });
  expect(mixed.readerText).toEqual(['Human question', 'Unclassified user text']);
  expect(mixed.inputContext?.map(({ kind, partIndex }) => [kind, partIndex])).toEqual([
    ['environment_context', 0],
    ['agents_md', 4],
  ]);
  expect(recognized.input[3]?.readerText).toEqual([environment]);
  expect(recognized.input[4]?.readerText).toEqual([environment]);
  expect(recognized.input[5]?.parts[0]?.text).toContain('Unknown wire payload');
  expect(recognized.input[7]?.interrupted).toBeUndefined();
  expect(recognized.input[8]?.interrupted).toBe(true);
  expect(ordinary.input.some((item) => item.inputContext)).toBe(false);
});

test('prompt context is ordered before its human input and respects the known replay boundary', async () => {
  const ledger = new Ledger(config('isolated'));
  try {
    const covered = [user('Earlier question'), contextualEnvironment];
    await ledger.ingest(Buffer.from(JSON.stringify(fixture(covered, { partial: true }))));
    const mixed = tagged(
      'user',
      [agentsKind, 'user.text', environmentKind],
      [text(agents), text('Latest question'), text(environment)],
    );
    const inserted = await ledger.ingest(
      Buffer.from(JSON.stringify(fixture([...covered, clientTime, mixed]))),
    );
    expect(await contextRows(ledger, inserted.id)).toEqual([
      [3, 2, 0, 'client_time'],
      [3, 3, 0, 'agents_md'],
    ]);
    expect(
      await ledger.db
        .query(
          "SELECT preview_json::json->>'text' FROM interaction_messages WHERE request_id=? AND side='input'",
        )
        .values(inserted.id),
    ).toEqual([['Latest question']]);
  } finally {
    await ledger.close();
  }
});

test('explicit rebuild repairs mixed context projections and leaves source coordinates and archive bytes intact', async () => {
  const cfg = config(crypto.randomUUID());
  let ledger = new Ledger(cfg);
  try {
    const mixed = tagged(
      'user',
      [agentsKind, 'user.text'],
      [text(agents), text('Synthetic question')],
    );
    const archive = Buffer.from(JSON.stringify(fixture([projectContext, clientTime, mixed])));
    const inserted = await ledger.ingest(archive);
    const rows = async () =>
      await ledger.db
        .query(
          'SELECT conversation_id,turn_index,input_chain,evidence_chain,retry_input_chain FROM requests WHERE id=?',
        )
        .get(inserted.id);
    const before = await rows();
    const staleTitle = `${agents}\nSynthetic question`;
    await ledger.db.query('UPDATE conversations SET title=?').run(staleTitle);
    await ledger.db.query('UPDATE requests SET last_user_text=?').run(staleTitle);
    await ledger.db
      .query(
        "UPDATE interaction_messages SET preview_json=? WHERE side='input' AND message_index=2",
      )
      .run(JSON.stringify({ text: staleTitle, truncated: false }));
    await ledger.db
      .query("INSERT INTO interaction_messages VALUES (?,'input',0,'prompt',?,0)")
      .run(inserted.id, JSON.stringify({ text: `${agents}\n${environment}`, truncated: false }));
    await ledger.rebuildConversations();
    await ledger.close();
    ledger = new Ledger(cfg);
    expect(
      await ledger.db.query('SELECT max(version) AS user_version FROM ledger_migrations').get(),
    ).toEqual({ user_version: SCHEMA_VERSION });
    expect(await rows()).toEqual(before);
    expect(await ledger.restore(inserted.id)).toEqual(archive);
    expect((await ledger.integrity()).mismatches).toBe(0);
    expect(await ledger.db.query('SELECT title FROM conversations').values()).toEqual([
      ['Synthetic question'],
    ]);
    expect(await ledger.db.query('SELECT last_user_text FROM requests').values()).toEqual([
      ['Synthetic question'],
    ]);
    expect(
      await ledger.db
        .query(
          "SELECT message_index,preview_json::json->>'text' FROM interaction_messages WHERE side='input'",
        )
        .values(),
    ).toEqual([[2, 'Synthetic question']]);
    expect(await contextRows(ledger, inserted.id)).toEqual([
      [2, 0, 0, 'agents_md'],
      [2, 0, 1, 'environment_context'],
      [2, 1, 0, 'client_time'],
      [2, 2, 0, 'agents_md'],
    ]);
  } finally {
    await ledger.close();
  }
});
