import { expect, test } from 'bun:test';
import type { Envelope } from '../src/contracts';
import { bodySearch } from '../src/server/body-search';
import { hash } from '../src/server/codec';
import type { Config } from '../src/server/config';
import {
  conversationDetail,
  conversations,
  interactionSteps,
  lookup,
  requests,
} from '../src/server/conversation-api';
import { interactions } from '../src/server/interaction-api';
import { SCHEMA_VERSION } from '../src/server/linking';
import { normalizeEnvelope } from '../src/server/normalize';
import { interactionText } from '../src/server/reply-reading';
import { Ledger } from './support/postgres';

function config(): Config {
  return {
    database: crypto.randomUUID(),
    maxStorageBytes: 32_000_000,
    reserveBytes: 256_000,
    maxBodyBytes: 1_048_576,
    source: 'synthetic',
    adminUser: 'admin',
    adminPassword: 'synthetic-admin-password',
    ingestToken: 'synthetic-ingest-token-12345678',
    maintenanceMs: 30000,
  };
}
function store(c = config()) {
  const s = new Ledger(c);
  return s;
}
const user = (text: string) => ({ role: 'user', content: text });
const assistant = (text: string) => ({ role: 'assistant', content: text });
interface Options {
  thread?: string;
  turn?: string;
  session?: string;
  parent?: string;
  fork?: string;
  kind?: string;
  window?: string;
  previous?: string;
  responseId?: string;
  partial?: boolean;
  error?: boolean;
  userId?: number | null;
  tokenId?: number;
  format?: string;
  entry?: string;
  model?: string;
  charge?: number | null;
}
function envelope(input: unknown[], answer = 'answer', o: Options = {}): Envelope {
  const declaration = {
    thread_id: o.thread,
    turn_id: o.turn,
    session_id: o.session,
    parent_thread_id: o.parent,
    forked_from_thread_id: o.fork,
    request_kind: o.kind,
    window_id: o.window,
    agent_name: 'worker',
    subagent_kind: 'explorer',
  };
  const body = {
    input,
    ...(o.previous ? { previous_response_id: o.previous } : {}),
    ...(o.thread
      ? { client_metadata: { 'x-codex-turn-metadata': JSON.stringify(declaration) } }
      : {}),
  };
  const output = [
    { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: answer }] },
  ];
  return {
    version: 2,
    upload_id: crypto.randomUUID(),
    source: 'synthetic',
    context: {
      format: o.format ?? 'openai_responses',
      entry: o.entry,
      model: o.model ?? 'test-model',
    },
    report: {
      requestId: crypto.randomUUID(),
      user: { id: o.userId === undefined ? 1 : o.userId },
      token: { id: o.tokenId ?? 1 },
      request: { body },
      response: {
        status: o.error ? 500 : 200,
        truncated: o.partial ?? false,
        ...(o.partial
          ? {
              events: [
                {
                  event: 'response.output_item.done',
                  data: { type: 'response.output_item.done', output_index: 0, item: output[0] },
                },
              ],
            }
          : { body: { id: o.responseId ?? crypto.randomUUID(), status: 'completed', output } }),
      },
      usage: { promptTokens: 3, completionTokens: 7 },
      cost: o.charge === null ? null : { quota: o.charge ?? 2 },
    },
  };
}
async function put(
  s: Ledger,
  input: unknown[],
  answer = 'answer',
  o: Options = {},
  receivedAt?: number,
) {
  const value = envelope(input, answer, o),
    bytes = Buffer.from(JSON.stringify(value));
  const result = await s.ingest(bytes, { receivedAt });
  expect(hash(await s.restore(result.id))).toBe(hash(bytes));
  return await row(s, result.id);
}
interface Row {
  id: number;
  parent_id: number | null;
  conversation_id: number | null;
  turn_index: number | null;
  link_rule: string | null;
  context_reset: string | null;
  thread_key: string | null;
  parent_coverage: number;
  evidence_chain: string | null;
  input_chain: string | null;
  announcements_valid: number;
  announced_output: string;
  completeness: string;
  retry_of: number | null;
  retry_of_turn: number | null;
  superseded: number;
  continuation_eligible: number;
  last_user_text: string;
  retry_input_chain: string;
}
async function row(s: Ledger, id: number) {
  return (await s.db.query<Row, [number]>('SELECT * FROM requests WHERE id=?').get(id))!;
}
async function conv(s: Ledger, id: number | null) {
  return (await s.db
    .query<Record<string, unknown>, [number | null]>('SELECT * FROM conversations WHERE id=?')
    .get(id))!;
}
async function remove(s: Ledger, id: number) {
  await (s as unknown as { deleteRoot(id: number): Promise<void> }).deleteRoot(id);
}

const surfaced = (text: string, phase?: string) => ({
  type: 'message',
  role: 'assistant',
  content: [{ type: 'output_text', text }],
  phase,
});

async function putOutput(s: Ledger, input: unknown[], output: unknown[], options: Options) {
  const value = envelope(input, '', options);
  value.report.response = {
    status: options.error ? 500 : 200,
    body: { id: options.responseId ?? crypto.randomUUID(), status: 'completed', output },
  };
  return await row(s, (await s.ingest(Buffer.from(JSON.stringify(value)))).id);
}

async function readingMessages(s: Ledger, groupId: number) {
  return (
    await s.db
      .query<{ request_id: number; kind: string; preview_json: string }, [number]>(
        `SELECT m.request_id,m.kind,m.preview_json FROM interaction_messages m
       JOIN interaction_steps s ON s.request_id=m.request_id WHERE s.group_id=?
       ORDER BY s.turn_index,m.side,m.message_index`,
      )
      .all(groupId)
  ).map(({ request_id, kind, preview_json }) => ({
    request_id,
    kind,
    ...JSON.parse(preview_json),
  }));
}

test('one declared interaction keeps real repeated prompts and indexed final text while steps stay separate', async () => {
  const s = store();
  const scope = { thread: 'main', turn: 'turn-one' };
  const call = { type: 'function_call', name: 'read', call_id: 'call', arguments: '{}' };
  const result = { type: 'function_call_output', call_id: 'call', output: 'tool-only evidence' };
  const first = await putOutput(s, [user('ask')], [surfaced('progress', 'commentary'), call], {
    ...scope,
    responseId: 'initial',
  });
  const next = await putOutput(
    s,
    [user('ask'), surfaced('progress', 'commentary'), call, result, user('ask'), user('extra')],
    [surfaced('untagged progress'), call],
    { ...scope, responseId: 'next' },
  );
  const finalText = `${'x'.repeat(2047)}😀 tail`;
  const final = await putOutput(
    s,
    [result],
    [surfaced('related process', 'commentary'), surfaced(finalText, 'final_answer')],
    { ...scope, previous: 'next' },
  );
  const other = await putOutput(s, [user('ask')], [surfaced('new turn answer')], {
    ...scope,
    turn: 'turn-two',
  });
  expect(next.parent_id).toBe(first.id);
  expect(final.conversation_id).toBe(first.conversation_id);
  expect(other.conversation_id).toBe(first.conversation_id);
  expect(await readingMessages(s, first.id)).toEqual([
    { request_id: first.id, kind: 'prompt', text: 'ask', truncated: false },
    { request_id: next.id, kind: 'prompt', text: 'ask', truncated: false },
    { request_id: next.id, kind: 'prompt', text: 'extra', truncated: false },
    { request_id: final.id, kind: 'answer', text: 'x'.repeat(2047), truncated: true },
  ]);
  expect(await readingMessages(s, other.id)).toEqual([
    { request_id: other.id, kind: 'prompt', text: 'ask', truncated: false },
    { request_id: other.id, kind: 'answer', text: 'new turn answer', truncated: false },
  ]);
  const normalized = normalizeEnvelope(JSON.parse((await s.detail(final.id)).received_json));
  expect(interactionText(normalized.output[1]!)).toBe(finalText);
  expect(
    await s.db
      .query('SELECT request_id FROM interaction_steps WHERE group_id=? ORDER BY turn_index')
      .all(first.id),
  ).toEqual([first, next, final].map(({ id }) => ({ request_id: id })));
  await s.db.transaction(() => remove(s, first.id));
  expect(
    await s.db.query('SELECT id,first_turn FROM interaction_groups WHERE id=?').get(first.id),
  ).toEqual({ id: first.id, first_turn: first.turn_index });
  await s.db.transaction(async () => {
    await remove(s, next.id);
    await remove(s, final.id);
  });
  expect(await s.db.query('SELECT id FROM interaction_groups WHERE id=?').get(first.id)).toBeNull();
  expect(await readingMessages(s, other.id)).toHaveLength(2);
  expect((await s.integrity()).checked).toBe(1);
});

test('a tool result alone does not turn an unlinked user prompt into replayed history', async () => {
  const s = store();
  const scope = { thread: 'root-input' };
  const call = { type: 'function_call', name: 'read', call_id: 'call', arguments: '{}' };
  const result = { type: 'function_call_output', call_id: 'call', output: 'tool evidence' };
  const prompt = user('question in the supplied input');
  const final = surfaced('final answer', 'final_answer');
  const unlinked = await putOutput(s, [prompt, result], [final], { ...scope, turn: 'first' });
  const carried = await putOutput(s, [prompt, call, result], [final], { ...scope, turn: 'second' });
  const appended = await putOutput(s, [prompt, call, result, user('new question')], [final], {
    ...scope,
    turn: 'third',
  });
  expect([unlinked.parent_id, carried.parent_id, appended.parent_id]).toEqual([null, null, null]);
  expect((await readingMessages(s, unlinked.id)).map(({ text }) => text)).toEqual([
    'question in the supplied input',
    'final answer',
  ]);
  expect((await readingMessages(s, carried.id)).map(({ text }) => text)).toEqual(['final answer']);
  expect((await readingMessages(s, appended.id)).map(({ text }) => text)).toEqual([
    'new question',
    'final answer',
  ]);
});

test('Claude surfaces text after closed server tools only when the assistant turn ends', async () => {
  const s = store();
  const preliminary = { type: 'text', text: 'I will look that up' };
  const call = { type: 'server_tool_use', id: 'server-call', name: 'web_search', input: {} };
  const result = {
    type: 'web_search_tool_result',
    tool_use_id: 'server-call',
    content: [{ type: 'web_search_result', title: 'tool evidence' }],
  };
  const final = { type: 'text', text: 'Here is the verified answer' };
  const client = { type: 'tool_use', id: 'client-call', name: 'lookup', input: {} };
  const capture = async (content: unknown[], stopReason: string, stream = false) => {
    const value = envelope([], '', { format: 'claude' });
    value.report.request = { body: { messages: [user('search question')] } };
    value.report.response = {
      status: 200,
      ...(stream
        ? {
            events: [
              ...content.flatMap((contentBlock, index) => [
                {
                  type: 'content_block_start',
                  index,
                  content_block: contentBlock,
                },
                { type: 'content_block_stop', index },
              ]),
              { type: 'message_delta', delta: { stop_reason: stopReason } },
              { type: 'message_stop' },
            ],
          }
        : { body: { id: crypto.randomUUID(), stop_reason: stopReason, content } }),
    };
    const saved = await s.ingest(Buffer.from(JSON.stringify(value)));
    return (await readingMessages(s, saved.id)).map(({ text }) => text);
  };
  expect(await capture([preliminary, call, result, final], 'end_turn')).toEqual([
    'search question',
    'Here is the verified answer',
  ]);
  expect(await capture([preliminary, call, result, final], 'end_turn', true)).toEqual([
    'search question',
    'Here is the verified answer',
  ]);
  expect(await capture([preliminary, call, result, final], 'pause_turn')).toEqual([
    'search question',
  ]);
  expect(await capture([preliminary, call, result, client, final], 'tool_use')).toEqual([
    'search question',
  ]);
  expect(await capture([preliminary, call, result, client, final], 'end_turn')).toEqual([
    'search question',
  ]);
  expect(await capture([preliminary, call, final], 'end_turn')).toEqual(['search question']);
});

test('reading membership isolates forks and subagents and keeps refusal or missing outcomes verifiable', async () => {
  const s = store();
  const scope = { thread: 'main', session: 'session', turn: 'one' };
  const root = await putOutput(s, [user('root')], [surfaced('doing', 'commentary')], {
    ...scope,
    responseId: 'root',
  });
  const main = await putOutput(s, [user('main')], [surfaced('main answer', 'final_answer')], {
    ...scope,
    previous: 'root',
  });
  const branch = await putOutput(
    s,
    [user('branch')],
    [
      { type: 'message', role: 'assistant', content: [{ type: 'refusal', refusal: 'declined' }] },
      surfaced('unknown phase', 'unknown'),
      { type: 'message', role: 'user', phase: 'final_answer', content: 'copied input' },
    ],
    { ...scope, thread: 'fork', fork: 'main', error: true },
  );
  const child = await putOutput(
    s,
    [user('child')],
    [surfaced('unverified process', 'commentary')],
    {
      ...scope,
      thread: 'child',
      parent: 'main',
    },
  );
  const old = await put(s, [user('old')], 'ordinary', { thread: 'main', session: 'session' });
  const oldNext = await put(s, [user('old next')], 'ordinary', {
    thread: 'main',
    session: 'session',
  });
  expect(main.conversation_id).toBe(root.conversation_id);
  expect(branch.conversation_id).not.toBe(root.conversation_id);
  expect((await conversationDetail(s, branch.conversation_id!)).forkedFromThread).toMatchObject({
    id: root.conversation_id,
    removed: false,
  });
  expect((await conversationDetail(s, root.conversation_id!)).branchesPreview).toEqual([
    { atTurn: null, id: branch.conversation_id!, title: 'branch' },
  ]);
  expect(child.conversation_id).not.toBe(root.conversation_id);
  expect(oldNext.conversation_id).toBe(old.conversation_id);
  expect((await readingMessages(s, root.id)).map(({ text }) => text)).toEqual([
    'root',
    'main',
    'main answer',
  ]);
  expect(await readingMessages(s, branch.id)).toEqual([
    { request_id: branch.id, kind: 'prompt', text: 'branch', truncated: false },
    { request_id: branch.id, kind: 'refusal', text: 'declined', truncated: false },
  ]);
  expect((await readingMessages(s, child.id)).map(({ text }) => text)).toEqual(['child']);
  expect((await readingMessages(s, old.id)).map(({ text }) => text)).toEqual(['old', 'ordinary']);
  expect((await readingMessages(s, oldNext.id)).map(({ text }) => text)).toEqual([
    'old next',
    'ordinary',
  ]);
});

test('a failed reading index write rolls back source archive, objects and membership together', async () => {
  const s = store();
  const bytes = Buffer.from(JSON.stringify(envelope([user('transaction')])));
  await s.db.exec(`ALTER TABLE interaction_messages ADD CONSTRAINT abort_reading CHECK (false)`);
  await expect(s.ingest(bytes)).rejects.toThrow('abort_reading');
  for (const table of [
    'requests',
    'objects',
    'conversations',
    'interaction_groups',
    'interaction_steps',
  ])
    expect(await s.db.query(`SELECT count(*) n FROM ${table}`).get()).toEqual({ n: 0 });
  await s.db.exec('ALTER TABLE interaction_messages DROP CONSTRAINT abort_reading');
  const saved = await s.ingest(bytes);
  expect(await s.restore(saved.id)).toEqual(bytes);
  expect(await readingMessages(s, saved.id)).toHaveLength(2);
});

test('repeated rebuilds preserve continuations, retries and true forks', async () => {
  const s = store();
  await put(s, [user('a')], 'A');
  const prefix = [user('a'), assistant('A')];
  await put(s, [...prefix, user('b')], 'B');
  await put(s, [...prefix, user('b')], 'B2');
  await put(s, [...prefix, user('edited')], 'edit');
  const topology = () =>
    s.db
      .query(`SELECT id, min(id) OVER (PARTITION BY conversation_id) AS root,
    parent_id,turn_index,link_rule,continuation_eligible,retry_of,retry_of_turn,superseded
    FROM requests ORDER BY id`)
      .all();
  const before = await topology();
  expect(before.map((r) => r.root)).toEqual([1, 1, 1, 4]);
  expect(before[2]?.retry_of).toBe(2);
  for (let i = 0; i < 2; i++) {
    await s.rebuildConversations();
    expect(await topology()).toEqual(before);
    expect((await s.integrity()).mismatches).toBe(0);
  }
});
test('exact prefix chains, same-input retries, edited branches, longest coverage and immutable own turn sequence', async () => {
  const s = store(),
    a = await put(s, [user('a')], 'A'),
    b = await put(s, [user('a'), assistant('A'), user('b')], 'B');
  const retry = await put(s, [user('a'), assistant('A'), user('b')], 'B2');
  const c = await put(s, [user('a'), assistant('A'), user('b'), assistant('B'), user('c')], 'C');
  expect(b.parent_id).toBe(a.id);
  expect(b.conversation_id).toBe(a.conversation_id);
  expect(b.turn_index).toBe(2);
  expect(retry.parent_id).toBe(a.id);
  expect(retry.conversation_id).toBe(a.conversation_id);
  expect(retry.turn_index).toBe(3);
  expect(retry.retry_of_turn).toBe(2);
  expect((await row(s, b.id)).superseded).toBe(1);
  const edited = await put(s, [user('a'), assistant('A'), user('edited')], 'edit');
  expect(edited.conversation_id).not.toBe(a.conversation_id);
  expect((await conv(s, edited.conversation_id)).forked_from_turn).toBe(1);
  expect((await conv(s, edited.conversation_id)).inherited_turns).toBe(1);
  expect(c.parent_id).toBe(b.id);
  expect(c.turn_index).toBe(4);
  expect((await conv(s, a.conversation_id)).own_turns).toBe(4);
  expect((await conv(s, a.conversation_id)).branch_count).toBe(1);
  await remove(s, b.id);
  expect((await row(s, c.id)).turn_index).toBe(4);
  expect((await row(s, c.id)).parent_coverage).toBe(4);
  const d = await put(s, [
    user('a'),
    assistant('A'),
    user('b'),
    assistant('B'),
    user('c'),
    assistant('C'),
    user('d'),
  ]);
  expect(d.turn_index).toBe(5);
  expect((await s.integrity()).mismatches).toBe(0);
});
test('equal best coverage remains ambiguous and cannot fall back to a shorter ancestor', async () => {
  const s = store();
  await put(s, [user('a')], 'A');
  const input = [user('a'), assistant('A'), user('b')];
  await put(s, input, 'B');
  await put(s, input, 'B');
  const child = await put(s, [...input, assistant('B'), user('c')]);
  expect(child.parent_id).toBeNull();
  expect(child.turn_index).toBe(1);
});
test('partial output needs recovered evidence; errors and missing identities cannot parent', async () => {
  const s = store(),
    p = await put(s, [user('a')], 'A', { partial: true });
  const onlyInput = await put(s, [user('a'), user('b')]);
  expect(onlyInput.parent_id).toBeNull();
  const child = await put(s, [user('a'), assistant('A'), user('b')]);
  expect(child.parent_id).toBe(p.id);
  expect(child.link_rule).toBe('prefix_partial');
  const error = await put(s, [user('err')], 'ERR', { error: true });
  expect(error.evidence_chain).toBeNull();
  expect((await put(s, [user('err'), assistant('ERR'), user('next')])).parent_id).toBeNull();
  await put(s, [user('scope')], 'S', { userId: null });
  expect(
    (await put(s, [user('scope'), assistant('S'), user('next')], undefined, { userId: null }))
      .parent_id,
  ).toBeNull();
  expect(
    (await put(s, [user('a'), assistant('A'), user('isolated')], undefined, { tokenId: 2 }))
      .parent_id,
  ).toBeNull();
  const nonchat = await put(s, [user('x')], undefined, { format: 'openai_alpha_search' });
  expect(nonchat.conversation_id).toBeNull();
});
test('previous_response_id is exclusive, ambiguous ids fail closed, and mixed modes have no chain', async () => {
  const s = store(),
    p = await put(s, [user('a')], 'A', { responseId: 'response-a' });
  const miss = await put(s, [user('a'), assistant('A'), user('b')], 'B', { previous: 'missing' });
  expect(miss.parent_id).toBeNull();
  expect(miss.input_chain).toBeNull();
  expect(miss.evidence_chain).toBeNull();
  const child = await put(s, [user('incremental')], 'B', { previous: 'response-a' });
  expect(child.parent_id).toBe(p.id);
  expect(child.link_rule).toBe('prev_id');
  expect(child.parent_coverage).toBe(0);
  await put(s, [user('duplicate')], 'D', { responseId: 'response-a' });
  expect(
    (await put(s, [user('next')], undefined, { previous: 'response-a' })).parent_id,
  ).toBeNull();
});
test('declared threads retain primary resets and branch routing; explicit ids do not cross threads', async () => {
  const s = store(),
    opts = { thread: 'main', session: 'session', window: 'window1' };
  const a = await put(s, [user('a')], 'A', { ...opts, responseId: 'a' }),
    b = await put(s, [user('new context')], 'B', { ...opts, window: 'window2' });
  expect(a.context_reset).toBeNull();
  expect(b.conversation_id).toBe(a.conversation_id);
  expect(b.context_reset).toBe('window_changed');
  expect(b.turn_index).toBe(2);
  const c = await put(s, [user('newer context')], 'C', { ...opts, window: 'window2' });
  expect(c.context_reset).toBe('no_prefix');
  const continued = await put(s, [user('a'), assistant('A'), user('b')], 'B', opts);
  const fork = await put(s, [user('a'), assistant('A'), user('fork')], 'F', opts);
  expect(continued.conversation_id).toBe(a.conversation_id);
  expect(fork.conversation_id).not.toBe(a.conversation_id);
  expect((await conv(s, fork.conversation_id)).thread_key).toBe(a.thread_key);
  const forkNext = await put(
    s,
    [user('a'), assistant('A'), user('fork'), assistant('F'), user('next')],
    'NEXT',
    opts,
  );
  expect(forkNext.conversation_id).toBe(fork.conversation_id);
  expect(
    (
      await put(s, [user('different')], undefined, {
        thread: 'other',
        session: 'session',
        previous: 'a',
      })
    ).parent_id,
  ).toBeNull();
});
test('subagents link after parent arrival, count once, and reject conflicting/self/cyclic declarations', async () => {
  const s = store(),
    child = await put(s, [user('child')], 'A', { thread: 'child', session: 's', parent: 'main' });
  expect(
    await s.db.query('SELECT subagent_of FROM threads WHERE thread_key=?').get(child.thread_key),
  ).toEqual({ subagent_of: null });
  const parent = await put(s, [user('main')], 'M', { thread: 'main', session: 's' });
  await put(s, [user('child again')], 'A', { thread: 'child', session: 's', parent: 'main' });
  expect(
    await s.db.query('SELECT subagent_of FROM threads WHERE thread_key=?').get(child.thread_key),
  ).toEqual({ subagent_of: parent.conversation_id });
  expect(
    await s.db
      .query('SELECT subagent_count FROM threads WHERE thread_key=?')
      .get(parent.thread_key),
  ).toEqual({ subagent_count: 1 });
  await put(s, [user('conflict')], 'C', { thread: 'child', session: 'different', parent: 'main' });
  expect(
    await s.db
      .query('SELECT conflict,subagent_of FROM threads WHERE thread_key=?')
      .get(child.thread_key),
  ).toEqual({ conflict: 1, subagent_of: null });
  expect(
    await s.db
      .query('SELECT subagent_count FROM threads WHERE thread_key=?')
      .get(parent.thread_key),
  ).toEqual({ subagent_count: 0 });
  const self = await put(s, [user('self')], 'S', { thread: 'self', session: 's', parent: 'self' });
  expect(
    await s.db.query('SELECT subagent_of FROM threads WHERE thread_key=?').get(self.thread_key),
  ).toEqual({ subagent_of: null });
  const a = await put(s, [user('cycle')], 'A', {
    thread: 'cycle-a',
    session: 's',
    parent: 'cycle-b',
  });
  const b = await put(s, [user('cycle')], 'B', {
    thread: 'cycle-b',
    session: 's',
    parent: 'cycle-a',
  });
  for (const r of [a, b])
    expect(
      await s.db.query('SELECT subagent_of FROM threads WHERE thread_key=?').get(r.thread_key),
    ).toEqual({ subagent_of: null });
  await remove(s, a.id);
  await remove(s, b.id);
  expect(
    await s.db
      .query('SELECT count(*) AS n FROM threads WHERE thread_key IN (?,?)')
      .get(a.thread_key, b.thread_key),
  ).toEqual({ n: 0 });
  const isolated = await put(s, [user('isolation')], 'I', {
    thread: 'main',
    session: 's',
    tokenId: 2,
  });
  expect(isolated.thread_key).not.toBe(parent.thread_key);
});
test('retention preserves primary tombstone numbering, declared origins and incremental aggregates', async () => {
  const s = store(),
    o = { thread: 'main', session: 's' };
  const a = await put(s, [user('a')], 'A', o, 10);
  const b = await put(s, [user('a'), assistant('A'), user('b')], 'B', o, 20);
  const branch = await put(
    s,
    [user('a'), assistant('A'), user('branch')],
    'F',
    { ...o, charge: null },
    30,
  );
  await remove(s, a.id);
  await remove(s, b.id);
  expect(await conv(s, a.conversation_id)).toBeNull();
  expect((await conv(s, branch.conversation_id)).forked_from_conversation).toBe(a.conversation_id);
  const reset = await put(s, [user('new')], 'N', o, 40);
  expect(reset.conversation_id).toBe(a.conversation_id);
  expect(reset.turn_index).toBe(3);
  expect(reset.context_reset).toBe('no_prefix');
  expect((await conv(s, reset.conversation_id)).own_turns).toBe(1);
  expect((await conv(s, reset.conversation_id)).input_tokens).toBe(3);
  expect((await conv(s, branch.conversation_id)).charge_quota).toBeNull();
  await remove(s, branch.id);
  expect((await conv(s, reset.conversation_id)).branch_count).toBe(0);
  await remove(s, reset.id);
  expect(await s.db.query('SELECT count(*) AS n FROM threads').get()).toEqual({ n: 0 });
  expect(await s.db.query('SELECT count(*) AS n FROM conversation_models').get()).toEqual({ n: 0 });
});
test('longer partial evidence outranks complete ancestor and disappearing parents fail closed', async () => {
  const s = store();
  const first = await put(s, [user('a')], 'A');
  const middleInput = [user('a'), assistant('A'), user('b')];
  const partial = await put(s, middleInput, 'B', { partial: true });
  const next = await put(s, [...middleInput, assistant('B'), user('c')]);
  expect(next.parent_id).toBe(partial.id);
  expect(next.link_rule).toBe('prefix_partial');
  const original = s.conversations.prepare.bind(s.conversations);
  s.conversations.prepare = async (normalized, meta) => {
    expect(s.db.inTransaction).toBe(true);
    const prepared = await original(normalized, meta);
    if (prepared.parent) await remove(s, prepared.parent.id);
    return prepared;
  };
  const afterRemoval = await put(s, [user('a'), assistant('A'), user('new')]);
  expect(afterRemoval.parent_id).toBeNull();
  expect(afterRemoval.conversation_id).not.toBe(first.conversation_id);
  expect(afterRemoval.turn_index).toBe(1);
});

test('retained declared child preserves missing-parent tombstone and bounded cleanup releases both', async () => {
  const s = store();
  const parent = await put(s, [user('main')], 'M', { thread: 'main', session: 's' });
  const child = await put(s, [user('child')], 'C', {
    thread: 'child',
    session: 's',
    parent: 'main',
  });
  await remove(s, parent.id);
  expect(await conv(s, parent.conversation_id)).toBeNull();
  expect(
    await s.db.query('SELECT subagent_of FROM threads WHERE thread_key=?').get(child.thread_key),
  ).toEqual({ subagent_of: parent.conversation_id });
  expect(await s.db.query('SELECT count(*) AS n FROM threads').get()).toEqual({ n: 2 });
  await remove(s, child.id);
  expect(await s.db.query('SELECT count(*) AS n FROM threads').get()).toEqual({ n: 0 });
});

test('consecutive 502-shaped siblings then success remain one conversation with superseded attempts', async () => {
  const s = store();
  const p = await put(s, [user('main')], 'P', { thread: 'main', session: 's' });
  const input = [user('main'), assistant('P'), user('same task')],
    failed: Row[] = [];
  for (let i = 0; i < 7; i++)
    failed.push(await put(s, input, '', { thread: 'main', session: 's', error: true }));
  const success = await put(s, input, 'OK', { thread: 'main', session: 's' });
  expect(success.conversation_id).toBe(p.conversation_id);
  expect(success.turn_index).toBe(9);
  expect(success.retry_of_turn).toBe(8);
  for (const attempt of failed) {
    expect(attempt.conversation_id).toBe(p.conversation_id);
    expect((await row(s, attempt.id)).superseded).toBe(1);
    expect(attempt.continuation_eligible).toBe(0);
  }
  expect((await conv(s, p.conversation_id)).branch_count).toBe(0);
  expect((await conv(s, p.conversation_id)).has_error).toBe(0);
  expect((await conv(s, p.conversation_id)).error_turns).toBe(7);
  expect((await conv(s, p.conversation_id)).charge_quota).toBe(18);
  await remove(s, success.id);
  expect((await conv(s, p.conversation_id)).has_error).toBe(1);
  expect((await row(s, failed.at(-1)!.id)).superseded).toBe(0);
});
test('no-evidence partial attempts leave the continuation slot free and retry flags track the last own turn', async () => {
  const s = store(),
    p = await put(s, [user('p')], 'P');
  const input = [user('p'), assistant('P'), user('next')];
  const partial = await put(s, input, '', { partial: true });
  expect(partial.evidence_chain).toBeNull();
  expect(partial.continuation_eligible).toBe(0);
  expect(partial.completeness).toBe('partial');
  const retry = await put(s, input, 'done');
  expect(retry.retry_of_turn).toBe(partial.turn_index);
  expect(retry.conversation_id).toBe(p.conversation_id);
  expect(retry.completeness).toBe('complete');
  const edited = await put(s, [user('p'), assistant('P'), user('edit')], 'edited');
  expect(edited.conversation_id).not.toBe(p.conversation_id);
  const noEvidence = await put(s, [user('root')], '', { partial: true });
  const different = await put(s, [user('root'), user('still unanchored')], 'done');
  expect(different.conversation_id).not.toBe(noEvidence.conversation_id);
});
test('retry anchors isolate undeclared roots, scopes, threads, and previous-response modes', async () => {
  const s = store();
  const a = await put(s, [user('common')], '', { error: true });
  const b = await put(s, [user('common')], 'done');
  expect(b.conversation_id).not.toBe(a.conversation_id);
  expect(b.retry_of_turn).toBeNull();
  const declared = await put(s, [user('common')], '', { thread: 't', error: true });
  const retry = await put(s, [user('common')], 'done', { thread: 't' });
  expect(retry.conversation_id).toBe(declared.conversation_id);
  expect(retry.retry_of_turn).toBe(1);
  expect(retry.context_reset).toBeNull();
  const otherThread = await put(s, [user('common')], 'done', { thread: 'other' });
  const otherToken = await put(s, [user('common')], 'done', { thread: 't', tokenId: 2 });
  expect(otherThread.retry_of_turn).toBeNull();
  expect(otherToken.retry_of_turn).toBeNull();
  const parent = await put(s, [user('p')], 'P', { responseId: 'parent' });
  const previous = await put(s, [user('incremental')], '', { previous: 'parent', error: true });
  const previousRetry = await put(s, [user('incremental')], 'done', { previous: 'parent' });
  expect(previousRetry.conversation_id).toBe(parent.conversation_id);
  expect(previousRetry.retry_of_turn).toBe(previous.turn_index);
  expect(previousRetry.input_chain).toBeNull();
  expect(previousRetry.evidence_chain).toBeNull();
  expect(previousRetry.continuation_eligible).toBe(1);
  const edit = await put(s, [user('incremental edit')], 'done', { previous: 'parent' });
  expect(edit.conversation_id).not.toBe(parent.conversation_id);
  const missed = await put(s, [user('same')], '', { previous: 'unknown-a', error: true });
  const missedRetry = await put(s, [user('same')], 'done', { previous: 'unknown-a' });
  const differentId = await put(s, [user('same')], 'done', { previous: 'unknown-b' });
  expect(missedRetry.conversation_id).toBe(missed.conversation_id);
  expect(differentId.conversation_id).not.toBe(missed.conversation_id);
});
test('real-user title fallback, one-time fill and latest-state retention use bounded projections', async () => {
  const s = store();
  const parent = await put(s, [user('real first')], 'A');
  const child = await put(
    s,
    [
      user('real first'),
      assistant('A'),
      { type: 'function_call_output', call_id: 'call', output: 'result' },
    ],
    'B',
  );
  // A content fork with no new user text falls back to the full-input real user summary.
  const fork = await put(
    s,
    [
      user('real first'),
      assistant('A'),
      { type: 'function_call_output', call_id: 'call', output: 'different' },
    ],
    'C',
  );
  expect(fork.conversation_id).not.toBe(parent.conversation_id);
  expect((await conv(s, fork.conversation_id)).title).toBe('real first');
  expect(fork.last_user_text).toBe('real first');
  const empty = await put(
    s,
    [{ role: 'user', content: [{ type: 'input_image', image_url: 'https://invalid.test/image' }] }],
    '',
    { thread: 'empty', error: true },
  );
  expect((await conv(s, empty.conversation_id)).title).toBe('');
  expect(empty.last_user_text).toBe('');
  const fill = await put(s, [user('first real title')], 'done', { thread: 'empty' });
  expect((await conv(s, fill.conversation_id)).title).toBe('first real title');
  const latest = await put(s, [user('later different title')], '', {
    thread: 'empty',
    partial: true,
  });
  expect((await conv(s, latest.conversation_id)).title).toBe('first real title');
  expect(latest.completeness).toBe('partial');
  expect((await conv(s, latest.conversation_id)).has_error).toBe(0);
  await remove(s, latest.id);
  expect(fill.completeness).toBe('complete');
  await remove(s, fill.id);
  expect((await conv(s, empty.conversation_id)).has_error).toBe(1);
  expect((await conv(s, empty.conversation_id)).title).toBe('first real title');
  expect(child.last_user_text).toBe('real first');
});

test('explicit rebuild preserves immutable roots, CAS, usage, charges, uploads and pins', async () => {
  const c = config(),
    s = store(c);
  const input = [user(`large root ${'x'.repeat(2500)}`)];
  const p = await put(s, input, 'P', { thread: 'main' });
  const retryInput = [...input, assistant('P'), user('next')];
  const failed = await put(s, retryInput, '', { thread: 'main', error: true });
  const success = await put(s, retryInput, 'OK', { thread: 'main' });
  const objects = await s.db.query('SELECT * FROM objects ORDER BY hash').all();
  expect(objects.length).toBeGreaterThan(0);
  const firstObject = (await s.db
    .query<{ hash: string; length: number }, []>('SELECT hash,length FROM objects LIMIT 1')
    .get())!;
  await s.db
    .query(
      'INSERT INTO uploads(upload_id,source,manifest_hash,manifest,envelope_hash,envelope_bytes,state,created_at,expires_at,updated_at,hint) VALUES(?,?,?,?,?,?,?,?,?,?,?)',
    )
    .run(
      'pending-synthetic',
      'synthetic',
      'm',
      '{}',
      'e',
      firstObject.length,
      'partial',
      1,
      Date.now() + 60_000,
      1,
      '{}',
    );
  await s.db
    .query('INSERT INTO pending_pins(upload_id,hash,length,idx,priority) VALUES(?,?,?,?,?)')
    .run('pending-synthetic', firstObject.hash, firstObject.length, 0, 0);
  const immutableSQL =
    'SELECT id,received_at,source,upload_id,host_request_id,model,channel,user_label,token_label,outcome,truncated,media,duration_ms,body_hash,body_length,wire_manifest_hash,storage_mode,payload FROM requests JOIN request_payloads ON id=request_id ORDER BY id';
  const original = await s.db.query(immutableSQL).all(),
    uploads = await s.db.query('SELECT * FROM uploads').all(),
    pins = await s.db.query('SELECT * FROM pending_pins').all();
  const expectedBytes = await s.restore(p.id);
  await s.db
    .query('UPDATE requests SET conversation_id=999,turn_index=99,parent_id=NULL WHERE id=?')
    .run(success.id);
  await s.close();
  const reopened = store(c);
  await reopened.rebuildConversations();
  expect(
    await reopened.db.query('SELECT max(version) AS user_version FROM ledger_migrations').get(),
  ).toEqual({
    user_version: SCHEMA_VERSION,
  });
  expect((await row(reopened, success.id)).conversation_id).toBe(
    (await row(reopened, p.id)).conversation_id,
  );
  expect((await row(reopened, success.id)).retry_of).toBe(failed.id);
  expect(await reopened.db.query(immutableSQL).all()).toEqual(original);
  expect(await reopened.db.query('SELECT * FROM objects ORDER BY hash').all()).toEqual(objects);
  expect(await reopened.db.query('SELECT * FROM uploads').all()).toEqual(uploads);
  expect(await reopened.db.query('SELECT * FROM pending_pins').all()).toEqual(pins);
  expect(await reopened.restore(p.id)).toEqual(expectedBytes);
  await reopened.rebuildConversations();
  expect(await reopened.db.query(immutableSQL).all()).toEqual(original);
  expect((await reopened.integrity()).mismatches).toBe(0);
});

test('incremental previous-response input titles use the first new real user text', async () => {
  const s = store();
  await put(s, [user('original')], 'P', { responseId: 'p' });
  await put(s, [user('first continuation')], 'done', { previous: 'p' });
  const edited = await put(s, [user('FIRST new text'), user('SECOND new text')], 'done', {
    previous: 'p',
  });
  expect((await conv(s, edited.conversation_id)).title).toBe('FIRST new text');
  expect(edited.last_user_text).toBe('SECOND new text');
  const missing = await put(
    s,
    [user('FIRST unobserved-anchor'), user('SECOND unobserved-anchor')],
    'done',
    { previous: 'missing' },
  );
  expect((await conv(s, missing.conversation_id)).title).toBe('FIRST unobserved-anchor');
});

test('retention restores supersession only within the same declared or undeclared thread scope', async () => {
  const s = store();
  const parent = await put(s, [user('root')], 'ROOT', { thread: 'main' });
  const input = [user('root'), assistant('ROOT'), user('same child')];
  const declaredFailure = await put(s, input, '', { thread: 'main', error: true });
  const undeclaredFailure = await put(s, input, '', { error: true });
  const declaredSuccess = await put(s, input, 'declared success', { thread: 'main' });
  const undeclaredSuccess = await put(s, input, 'undeclared success');
  for (const item of [declaredFailure, undeclaredFailure, declaredSuccess, undeclaredSuccess])
    expect(item.conversation_id).toBe(parent.conversation_id);
  expect(declaredSuccess.retry_of).toBe(declaredFailure.id);
  expect(undeclaredSuccess.retry_of).toBe(undeclaredFailure.id);
  expect((await row(s, declaredFailure.id)).superseded).toBe(1);
  expect((await row(s, undeclaredFailure.id)).superseded).toBe(1);
  await remove(s, undeclaredSuccess.id);
  expect((await row(s, undeclaredFailure.id)).superseded).toBe(0);
  expect((await row(s, declaredFailure.id)).superseded).toBe(1);
  expect((await row(s, declaredSuccess.id)).superseded).toBe(0);
  await remove(s, declaredSuccess.id);
  expect((await row(s, declaredFailure.id)).superseded).toBe(0);
  expect((await conv(s, parent.conversation_id)).has_error).toBe(1);
});

test('previous-response slot occupancy uses recovered completed output without becoming prefix evidence', async () => {
  const s = store();
  const parent = await put(s, [user('root')], 'ROOT', { responseId: 'parent' });
  const partial = await put(s, [user('incremental')], 'recovered', {
    previous: 'parent',
    partial: true,
  });
  expect(partial.continuation_eligible).toBe(1);
  expect(partial.evidence_chain).toBeNull();
  expect(partial.input_chain).toBeNull();
  const edited = await put(s, [user('edited incremental')], 'done', { previous: 'parent' });
  expect(edited.conversation_id).not.toBe(parent.conversation_id);
  expect((await conv(s, edited.conversation_id)).forked_from_conversation).toBe(
    parent.conversation_id,
  );
  const prefix = await put(s, [user('incremental'), assistant('recovered'), user('next')], 'done');
  expect(prefix.parent_id).toBeNull();
  const other = await put(s, [user('other root')], 'OTHER', { responseId: 'other-parent' });
  const emptyPartial = await put(s, [user('empty incremental')], '', {
    previous: 'other-parent',
    partial: true,
  });
  expect(emptyPartial.continuation_eligible).toBe(0);
  const continuation = await put(s, [user('different incremental')], 'done', {
    previous: 'other-parent',
  });
  expect(continuation.conversation_id).toBe(other.conversation_id);
  expect(continuation.retry_of).toBeNull();
  expect((await conv(s, other.conversation_id)).branch_count).toBe(0);
});

const reasoningItem = (id: string) => ({ type: 'reasoning', id, status: 'completed', summary: [] });
const callItem = (id: string, args = '{}') => ({
  type: 'function_call',
  id,
  call_id: `call-${id}`,
  name: 'tool',
  arguments: args,
  status: 'completed',
});
const toolResult = (id: string) => ({
  type: 'function_call_output',
  call_id: `call-${id}`,
  output: 'result',
});
const itemAdded = (index: number, item: unknown) => ({
  event: 'response.output_item.added',
  data: { type: 'response.output_item.added', output_index: index, item },
});
const itemDone = (index: number, item: unknown) => ({
  event: 'response.output_item.done',
  data: { type: 'response.output_item.done', output_index: index, item },
});
async function streamPut(
  s: Ledger,
  input: unknown[],
  events: unknown[],
  o: Options = { thread: 'main', session: 'session' },
) {
  const value = envelope(input, '', o);
  value.report.response = { status: o.error ? 502 : 200, truncated: true, events };
  const bytes = Buffer.from(JSON.stringify(value)),
    result = await s.ingest(bytes);
  expect(hash(await s.restore(result.id))).toBe(hash(bytes));
  return await row(s, result.id);
}
function announcedEvents(reasonId: string, callId: string, completed = false) {
  const reason = reasoningItem(reasonId),
    call = callItem(callId);
  return [
    itemAdded(0, reason),
    itemDone(0, reason),
    itemAdded(1, call),
    ...(completed ? [itemDone(1, call)] : []),
  ];
}
test('41–44 partial tool-loop shape links ordered reasoning, completed calls and announced calls in one conversation', async () => {
  const s = store(),
    base = [user('do work')];
  const first = await streamPut(s, base, announcedEvents('reason41', 'tool41', true));
  const input42 = [...base, reasoningItem('reason41'), callItem('tool41'), toolResult('tool41')];
  const second = await streamPut(s, input42, announcedEvents('reason42', 'tool42'));
  const input43 = [
    ...input42,
    reasoningItem('reason42'),
    callItem('tool42', '{"received":"full arguments"}'),
    toolResult('tool42'),
  ];
  const third = await streamPut(s, input43, announcedEvents('reason43', 'tool43'));
  const last = await put(
    s,
    [
      ...input43,
      reasoningItem('reason43'),
      callItem('tool43'),
      toolResult('tool43'),
      user('optional new suffix'),
    ],
    'done',
    { thread: 'main', session: 'session' },
  );
  expect(second.parent_id).toBe(first.id);
  expect(second.link_rule).toBe('prefix_partial');
  expect(third.parent_id).toBe(second.id);
  expect(third.parent_coverage).toBe(input42.length);
  expect(third.link_rule).toBe('prefix_partial');
  expect(last.parent_id).toBe(third.id);
  expect(last.parent_coverage).toBe(input43.length);
  expect(last.link_rule).toBe('prefix_partial');
  for (const r of [first, second, third, last])
    expect(r.conversation_id).toBe(first.conversation_id);
  expect(last.turn_index).toBe(4);
  expect((await conv(s, first.conversation_id)).branch_count).toBe(0);
  const stored = JSON.parse(second.announced_output);
  expect(stored).toHaveLength(2);
  expect(stored[0].completedHash).toMatch(/^[a-f0-9]{64}$/);
  expect(stored[1].idHash).toMatch(/^[a-f0-9]{64}$/);
  expect(second.announced_output.includes('reason42')).toBe(false);
  expect(second.announced_output.includes('tool42')).toBe(false);
  expect((await s.integrity()).mismatches).toBe(0);
});
test('announced continuation rejects id/type/order/completed-payload mismatch and malformed announcement lists', async () => {
  for (const variant of [
    'id',
    'type',
    'order',
    'completed',
    'completed-id',
    'gap',
    'missing',
    'duplicate',
    'overflow',
    'oversized',
  ] as const) {
    const s = store(),
      base = [user(`base-${variant}`)],
      reason = reasoningItem('r'),
      call = callItem('c');
    let events = announcedEvents('r', 'c');
    if (variant === 'gap') events = [itemAdded(1, call)];
    if (variant === 'missing')
      events = [itemAdded(0, { type: 'function_call', name: 'tool', arguments: '' })];
    if (variant === 'duplicate') events = [itemAdded(0, call), itemAdded(1, call)];
    if (variant === 'overflow')
      events = Array.from({ length: 257 }, (_, i) => itemAdded(i, callItem(`c${i}`)));
    if (variant === 'oversized') events = [itemAdded(0, { ...call, id: 'x'.repeat(513) })];
    const parent = await streamPut(s, base, events);
    const echo: unknown[] = [reason, call];
    if (variant === 'id') echo[1] = callItem('different');
    if (variant === 'type') echo[1] = { type: 'reasoning', id: 'c', summary: [] };
    if (variant === 'order') echo.reverse();
    if (variant === 'completed-id') echo[0] = reasoningItem('different-reason');
    if (variant === 'completed')
      echo[0] = { ...reason, summary: [{ type: 'summary_text', text: 'changed' }] };
    const child = await put(s, [...base, ...echo, toolResult('c')], 'done', {
      thread: 'main',
      session: 'session',
    });
    expect(child.parent_id).toBeNull();
    if (['gap', 'missing', 'duplicate', 'overflow', 'oversized'].includes(variant)) {
      expect(parent.announcements_valid).toBe(0);
      expect(parent.announced_output).toBe('[]');
    }
  }
});
test('announced continuation requires exact input/domain/thread, excludes errors and undeclared requests', async () => {
  for (const variant of [
    'input',
    'thread',
    'token',
    'user',
    'protocol',
    'error',
    'undeclared',
    'previous',
  ] as const) {
    const s = store(),
      base = [user('base')];
    const options: Options = {
      thread: 'main',
      session: 'session',
      ...(variant === 'error' ? { error: true } : {}),
      ...(variant === 'undeclared' ? { thread: undefined } : {}),
      ...(variant === 'previous' ? { previous: 'unknown' } : {}),
    };
    const parent = await streamPut(s, base, announcedEvents('r', 'c'), options);
    const childOptions: Options = {
      thread: 'main',
      session: 'session',
      ...(variant === 'thread' ? { thread: 'other' } : {}),
      ...(variant === 'token' ? { tokenId: 2 } : {}),
      ...(variant === 'user' ? { userId: 2 } : {}),
      // Changing the upstream format alone is a legitimate channel switch.
      ...(variant === 'protocol' ? { entry: 'openai' } : {}),
      ...(variant === 'undeclared' ? { thread: undefined } : {}),
    };
    const child = await put(
      s,
      [
        ...(variant === 'input' ? [user('changed')] : base),
        reasoningItem('r'),
        callItem('c'),
        toolResult('c'),
      ],
      'done',
      childOptions,
    );
    expect(child.parent_id).toBeNull();
    if (variant === 'protocol') expect(child.conversation_id).toBeNull();
    if (['error', 'undeclared', 'previous'].includes(variant))
      expect(parent.announcements_valid).toBe(0);
  }
});
test('announced candidates compete with prefix coverage, ties fail closed and dual-path same-parent is counted once', async () => {
  const s = store(),
    base = [user('base')];
  const both = await streamPut(s, base, announcedEvents('r', 'c', true));
  const child = await put(
    s,
    [...base, reasoningItem('r'), callItem('c'), toolResult('c')],
    'done',
    { thread: 'main', session: 'session' },
  );
  expect(child.parent_id).toBe(both.id);
  expect(child.context_reset).toBeNull();
  const a = await streamPut(s, [user('tie')], announcedEvents('r2', 'c2'));
  await streamPut(s, [user('tie')], announcedEvents('r2', 'c2'));
  const ambiguous = await put(
    s,
    [user('tie'), reasoningItem('r2'), callItem('c2'), toolResult('c2')],
    'done',
    { thread: 'main', session: 'session' },
  );
  expect(ambiguous.parent_id).toBeNull();
  expect(ambiguous.context_reset).toBe('no_prefix');
  expect(a.id).toBeGreaterThan(both.id);
  // A longer announced-item coverage beats a shorter complete-prefix candidate.
  const shared = [user('rank')];
  const shorter = await put(s, shared, 'answer', { thread: 'main', session: 'session' });
  const longBase = [...shared, assistant('answer'), user('new')];
  const longer = await streamPut(s, longBase, announcedEvents('r3', 'c3'));
  const winner = await put(
    s,
    [...longBase, reasoningItem('r3'), callItem('c3'), toolResult('c3')],
    'done',
    { thread: 'main', session: 'session' },
  );
  expect(winner.parent_id).toBe(longer.id);
  expect(winner.parent_id).not.toBe(shorter.id);
});

test('announced metadata mutation after prepare rejects the parent in the final transaction', async () => {
  const s = store(),
    base = [user('base')];
  const parent = await streamPut(s, base, announcedEvents('r', 'c'));
  const original = s.conversations.prepare.bind(s.conversations);
  s.conversations.prepare = async (normalized, meta) => {
    expect(s.db.inTransaction).toBe(true);
    const prepared = await original(normalized, meta);
    expect(prepared.parent?.id).toBe(parent.id);
    await s.db
      .query("UPDATE requests SET announced_output='[]',announcements_valid=0 WHERE id=?")
      .run(parent.id);
    return prepared;
  };
  const child = await put(
    s,
    [...base, reasoningItem('r'), callItem('c'), toolResult('c')],
    'done',
    { thread: 'main', session: 'session' },
  );
  expect(child.parent_id).toBeNull();
  expect(child.parent_coverage).toBe(0);
  expect(child.context_reset).toBe('no_prefix');
  expect((await s.integrity()).mismatches).toBe(0);
});
test('announcement projections stay bounded and count toward storage accounting with indexed candidate lookup', async () => {
  const s = store(),
    base = [user('metadata')];
  const before = (await s.metrics()).logical;
  const events = Array.from({ length: 256 }, (_, i) => itemAdded(i, callItem(`item-${i}`)));
  const parent = await streamPut(s, base, events);
  expect(parent.announcements_valid).toBe(1);
  const json = JSON.parse(parent.announced_output);
  expect(json).toHaveLength(256);
  expect(Buffer.byteLength(parent.announced_output)).toBeLessThanOrEqual(65_536);
  expect((await s.metrics()).logical - before).toBeGreaterThanOrEqual(
    Buffer.byteLength(parent.announced_output),
  );
  const echo = Array.from({ length: 256 }, (_, i) => callItem(`item-${i}`));
  const child = await put(s, [...base, ...echo, user('suffix')], 'done', {
    thread: 'main',
    session: 'session',
  });
  expect(child.parent_id).toBe(parent.id);
  expect(child.parent_coverage).toBe(base.length);
});

test('completed partial-body output cannot use announced ids to accept an edited payload', async () => {
  const s = store(),
    base = [user('partial-body')],
    call = callItem('body-call', '{"exact":true}');
  const value = envelope(base, '', { thread: 'main', session: 'session' });
  value.report.response = {
    status: 200,
    truncated: true,
    body: { status: 'incomplete', output: [call] },
    events: [itemAdded(0, { ...call, status: 'in_progress', arguments: '' })],
  };
  const bytes = Buffer.from(JSON.stringify(value));
  const inserted = await s.ingest(bytes),
    parent = await row(s, inserted.id);
  expect(JSON.parse(parent.announced_output)[0].completedHash).toHaveLength(64);
  const edited = await put(
    s,
    [...base, callItem('body-call', '{"exact":false}'), toolResult('body-call')],
    'done',
    { thread: 'main', session: 'session' },
  );
  expect(edited.parent_id).toBeNull();
  const exact = await put(s, [...base, call, toolResult('body-call')], 'done', {
    thread: 'main',
    session: 'session',
  });
  expect(exact.parent_id).toBe(parent.id);
  expect(await s.restore(parent.id)).toEqual(bytes);
});
test('announced continuation preserves empty and system-only input parent exclusion', async () => {
  for (const base of [[], [{ role: 'system', content: 'system-only' }]]) {
    const s = store(),
      parent = await streamPut(s, base, announcedEvents('r', 'c'));
    const child = await put(
      s,
      [...base, reasoningItem('r'), callItem('c'), toolResult('c')],
      'done',
      { thread: 'main', session: 'session' },
    );
    expect(parent.announcements_valid).toBe(0);
    expect(parent.evidence_chain).toBeNull();
    expect(child.parent_id).toBeNull();
  }
});

test('complete Codex turns override inferred branches without losing source linkage, attempts or accounting', async () => {
  const s = store();
  const scope = { thread: 'same', turn: 'one', session: 'current' };
  const root = await put(s, [user('task')], 'starting', { ...scope, responseId: 'anchor' });
  const first = await put(s, [user('first supplement')], 'working', {
    ...scope,
    previous: 'anchor',
  });
  const final = await putOutput(
    s,
    [user('second supplement')],
    [surfaced('delivered', 'final_answer')],
    {
      ...scope,
      previous: 'anchor',
      window: 'later',
    },
  );
  const compact = await putOutput(
    s,
    [user('task')],
    [{ type: 'compaction', encrypted_content: 'opaque' }],
    {
      ...scope,
      format: 'openai_responses_compaction',
      kind: 'compaction',
    },
  );
  expect(first.parent_id).toBe(root.id);
  expect(final.parent_id).toBe(root.id);
  expect(compact.retry_of).toBeNull();
  for (const step of [first, final, compact])
    expect(step.conversation_id).toBe(root.conversation_id);
  expect(await conv(s, root.conversation_id)).toMatchObject({
    own_turns: 4,
    charge_quota: 8,
    branch_count: 0,
  });
  const page = await interactions(s, root.conversation_id!, new URLSearchParams());
  expect(page.interactions).toHaveLength(1);
  expect(page.interactions[0]).toMatchObject({
    id: root.id,
    stepCount: 4,
    messages: expect.arrayContaining([
      expect.objectContaining({ text: 'delivered', kind: 'assistant' }),
    ]),
  });
  const noDeclaration = await put(s, [user('ordinary compact')], '', {
    format: 'openai_responses_compaction',
  });
  expect(noDeclaration.conversation_id).toBeNull();
});

test('Codex reading uses fully evidenced gateway starts without changing exact request anchors', async () => {
  const s = store();
  const scope = { thread: 'late-uploads', turn: 'logical-order' };
  const send = async (text: string, answer: string, startedAt: number | null, phase?: string) => {
    const e = envelope([user(text)], '', { ...scope, previous: 'unretained-first-response' });
    if (startedAt !== null) e.report.startedAt = startedAt;
    e.report.response = {
      status: 200,
      body: { status: 'completed', output: [surfaced(answer, phase)] },
    };
    return {
      ...(await s.ingest(Buffer.from(JSON.stringify(e)))),
      requestId: String(e.report.requestId),
    };
  };
  const base = Date.now() - 5000;
  const first = await send('original', 'starting', base + 100, 'commentary');
  const last = await send('final details', 'final result', base + 300, 'final_answer');
  const late = await send('earlier supplement', 'intermediate ordinary text', base + 200);
  expect((await row(s, late.id)).turn_index).toBeGreaterThan((await row(s, last.id)).turn_index!);
  const cid = (await row(s, first.id)).conversation_id!;
  const page = await interactions(
    s,
    cid,
    new URLSearchParams({ anchor: String((await row(s, late.id)).turn_index) }),
  );
  expect(page.interactions[0]?.messages.map(({ text }) => text)).toEqual([
    'original',
    'earlier supplement',
    'final details',
    'final result',
  ]);
  expect((await lookup(s, new URLSearchParams({ q: late.requestId }))).candidates[0]).toMatchObject(
    {
      conversationId: cid,
      turnIndex: (await row(s, late.id)).turn_index,
      interactionId: first.id,
    },
  );
  await send('time absent', 'latest recorded answer', null);
  const receiptOrder = await interactions(s, cid, new URLSearchParams());
  expect(receiptOrder.interactions[0]?.messages.map(({ text }) => text)).toEqual([
    'original',
    'final details',
    'earlier supplement',
    'latest recorded answer',
  ]);
  expect(receiptOrder.interactions[0]?.messages.some(({ stepAt }) => stepAt !== undefined)).toBe(
    false,
  );
});

test('Codex environment classification survives rebuilding and handles newly ingested requests', async () => {
  const c = config();
  const s = store(c);
  const text =
    '<environment_context>\n  <current_date>2026-12-02</current_date>\n  <filesystem><workspace_roots><root>C:\\Test</root></workspace_roots><permission_profile type="disabled"><file_system type="unrestricted" /></permission_profile></filesystem>\n</environment_context>';
  function block(value: string) {
    return { type: 'message', role: 'user', content: [{ type: 'input_text', text: value }] };
  }
  const mixed = block(
    text.replace('</environment_context>', 'A human question\n</environment_context>'),
  );
  const archived = await put(s, [block(text), user('Actual question')], 'First answer', {
    thread: 'environment-input',
    turn: 'one',
  });
  const raw = await s.restore(archived.id);
  await s.rebuildConversations();
  const reopened = s;
  const cid = archived.conversation_id!;
  const promptTexts = async (groupId: number) =>
    (await interactions(reopened, cid, new URLSearchParams())).interactions
      .find((group) => group.id === groupId)!
      .messages.filter((message) => message.kind === 'user')
      .map((message) => message.text);
  expect(await promptTexts(archived.id)).toEqual(['Actual question']);
  expect((await conv(reopened, cid))?.title).toBe('Actual question');
  expect((await row(reopened, archived.id)).last_user_text).toBe('Actual question');
  expect(await reopened.restore(archived.id)).toEqual(raw);
  const evidence = (
    await interactionSteps(reopened, cid, new URLSearchParams({ interaction: String(archived.id) }))
  ).fragments;
  expect(evidence).toContainEqual(
    expect.objectContaining({
      type: 'message',
      side: 'input',
      role: 'user',
      kind: 'context',
      name: 'environment_context',
    }),
  );
  expect(evidence).toContainEqual(expect.objectContaining({ type: 'chunk', text }));

  const emitted = await put(
    reopened,
    [user('First message'), block(text), mixed, user('Second message')],
    'Second answer',
    { thread: 'environment-input', turn: 'two', previous: 'not-captured' },
  );
  expect(await promptTexts(emitted.id)).toEqual([
    'First message',
    mixed.content[0]!.text,
    'Second message',
  ]);
  const outsideCodex = normalizeEnvelope(envelope([block(text)], 'Outside Codex', {}));
  expect(outsideCodex.input[0]?.kind).toBe('user');
});

test('conversation bounds follow audit time on late insert, rebuild and deletion', async () => {
  const s = store();
  const base = Date.now() - 5000;
  const emit = async (start: number, receipt: number) => {
    const value = envelope([user('shared thread')], 'answer', {
      thread: 'audit-bounds',
      turn: 'shared-turn',
    });
    value.report.startedAt = start;
    return s.ingest(Buffer.from(JSON.stringify(value)), { receivedAt: receipt });
  };
  const late = await emit(base + 20, base + 1000);
  const early = await emit(base + 10, base + 2000);
  const cid = (await row(s, late.id)).conversation_id;
  expect((await row(s, early.id)).conversation_id).toBe(cid);
  expect(await conv(s, cid)).toMatchObject({ first_at: base + 10, last_at: base + 20 });
  await s.rebuildConversations();
  expect(await conv(s, cid)).toMatchObject({ first_at: base + 10, last_at: base + 20 });
  await s.db.transaction(() => remove(s, early.id));
  expect(await conv(s, cid)).toMatchObject({ first_at: base + 20, last_at: base + 20 });
});

test('converted Codex requests preserve threads and gateway usage through an offline copy rebuild', async () => {
  const s = store();
  const options = { thread: 'cross-channel', turn: 'one' };
  const first = await put(s, [user('question')], 'answer', options);
  const second = envelope([user('question'), assistant('answer'), user('next')], 'second', {
    ...options,
    turn: 'two',
    entry: 'openai_responses',
    format: 'claude',
  });
  second.report.usage = {
    promptTokens: 100,
    cacheTokens: 40,
    cacheCreationTokens: 20,
    completionTokens: 4,
  };
  second.report.cost = { quota: 123, usd: 0.25 };
  second.context.channelId = 42;
  const bytes = Buffer.from(JSON.stringify(second));
  const { id } = await s.ingest(bytes);
  const getRows = async (source: Ledger) =>
    await source.db
      .query(
        'SELECT id,protocol,conversation_id,parent_id,thread_key,input_total_tokens,charge_quota,charge_usd FROM requests ORDER BY id',
      )
      .all();
  expect(first.thread_key).toBeTruthy();
  expect((await getRows(s))[1]).toMatchObject({
    protocol: 'openai_responses',
    conversation_id: first.conversation_id,
    parent_id: first.id,
    thread_key: first.thread_key,
    input_total_tokens: 160,
    charge_quota: 123,
    charge_usd: 0.25,
  });
  const standalone = envelope([user('ambiguous')], 'answer', {
    ...options,
    entry: 'other',
    format: 'claude',
  });
  standalone.report.usage = { inputTokensTotal: 10, promptTokens: 5 };
  await s.ingest(Buffer.from(JSON.stringify(standalone)));
  expect((await getRows(s))[2]).toMatchObject({
    protocol: 'unknown',
    conversation_id: null,
    thread_key: null,
    input_total_tokens: 10,
    charge_quota: 2,
  });
  const copyConfig = config();
  copyConfig.database = s.config.database;
  const copy = store(copyConfig);
  expect(await copy.rebuildThinking()).toBe(3);
  await copy.rebuildConversations();
  expect(await copy.integrity()).toMatchObject({ checked: 3, mismatches: 0 });
  expect(await getRows(copy)).toEqual(await getRows(s));
  expect(hash(await copy.restore(id))).toBe(hash(bytes));
});

test('entry must be a bounded category, never a raw client path', async () => {
  const s = store();
  for (const entry of ['/v1/responses', 'unknown', '', false, null, {}]) {
    const value = envelope([user('question')]);
    value.context.entry = entry;
    await expect(s.ingest(Buffer.from(JSON.stringify(value)))).rejects.toThrow('invalid_envelope');
  }
});

test('a Chat custom tool result continues its parent even with an upstream switch', async () => {
  const s = store();
  const call = { id: 'c', type: 'custom', custom: { name: 'patch', input: 'diff text' } };
  async function chatRequest(messages: unknown[], message: object, format: string) {
    const value = envelope([], '', { entry: 'openai', format });
    value.report.request = { body: { messages } };
    value.report.response = {
      status: 200,
      body: { choices: [{ message, finish_reason: 'stop' }] },
    };
    const { id } = await s.ingest(Buffer.from(JSON.stringify(value)));
    return await row(s, id);
  }
  const first = await chatRequest(
    [user('edit')],
    { role: 'assistant', content: '', tool_calls: [call] },
    'openai_responses',
  );
  const second = await chatRequest(
    [
      user('edit'),
      { role: 'assistant', content: null, tool_calls: [call] },
      { role: 'tool', tool_call_id: 'c', content: 'ok' },
    ],
    assistant('done'),
    'openai',
  );
  expect(second.parent_id).toBe(first.id);
  expect(second.conversation_id).toBe(first.conversation_id);
});

test('one converted turn includes failed requests, retries, memory and compaction once each', async () => {
  const s = store();
  const scope = { thread: 'active', turn: 'one', entry: 'openai_responses', format: 'claude' };
  const failed = await put(s, [user('question')], '', { ...scope, error: true, charge: 1 });
  const retry = await put(s, [user('question')], 'done', { ...scope, charge: 2 });
  const memory = await put(s, [user('memory')], 'summary', { ...scope, kind: 'memory', charge: 4 });
  const compact = await putOutput(s, [user('question')], [{ type: 'compaction' }], {
    ...scope,
    entry: 'openai_responses_compaction',
    charge: 8,
  });
  for (const step of [retry, memory, compact])
    expect(step.conversation_id).toBe(failed.conversation_id);
  expect(retry.retry_of).toBe(failed.id);
  const page = await interactions(s, retry.conversation_id!, new URLSearchParams());
  expect(page.interactions).toHaveLength(1);
  expect(page.interactions[0]).toMatchObject({
    stepCount: 4,
    archivedCost: { requestCount: 4, quota: { total: 15 } },
  });
});

test('only dedicated memory conversations are hidden from default lists and body search', async () => {
  const s = store();
  async function task(declaration: object | string) {
    const e = envelope([]);
    e.report.request = {
      body: {
        input: [user('memory sample')],
        client_metadata: {
          'x-codex-turn-metadata':
            typeof declaration === 'string' ? declaration : JSON.stringify(declaration),
        },
      },
    };
    const { id } = await s.ingest(Buffer.from(JSON.stringify(e)));
    return await row(s, id);
  }
  const detached = await task({ request_kind: 'memory' });
  const source = await task({
    thread_id: 'source',
    request_kind: 'turn',
    thread_source: 'memory_consolidation',
  });
  const trigger = await task({
    thread_id: 'trigger',
    request_kind: 'turn',
    turn_trigger: 'memory_consolidation',
  });
  const ordinary = await task('malformed memory_consolidation');
  const visible = await task({ thread_id: 'mixed', request_kind: 'memory' });
  const normal = await put(s, [user('normal')], 'answer', { thread: 'mixed', turn: 'two' });
  expect(visible.conversation_id).toBe(normal.conversation_id);
  expect(detached.thread_key).toBeNull();
  const list = async (params: Record<string, string> = {}) =>
    (await conversations(s, new URLSearchParams(params))).rows;
  const hidden = [detached, source, trigger].map((r) => r.conversation_id!);
  const scopes: Record<string, string>[] = [{}, { sort: 'cost' }, { kind: 'main' }, { from: '0' }];
  for (const params of scopes) {
    expect(new Set((await list(params)).map((r) => r.id))).toEqual(
      new Set([ordinary.conversation_id!, normal.conversation_id!]),
    );
  }
  expect(new Set((await list({ kind: 'background' })).map((r) => r.id))).toEqual(new Set(hidden));
  expect((await list({ kind: 'background', sort: 'cost' })).every((r) => r.background)).toBe(true);
  expect(await list({ kind: 'all' })).toHaveLength(5);
  expect((await conversationDetail(s, source.conversation_id!)).conversation.background).toBe(true);
  expect((await requests(s, new URLSearchParams())).rows.filter((r) => r.memory)).toHaveLength(4);
  expect((await bodySearch(s, { query: 'memory sample' })).rows).toHaveLength(2);
  expect((await bodySearch(s, { query: 'memory sample', kind: 'background' })).rows).toHaveLength(
    3,
  );
  const raw = await s.restore(detached.id);
  await s.db.exec("UPDATE requests SET request_kind='turn' WHERE request_kind='memory'");
  expect(await list()).toHaveLength(5);
  expect(await s.backfillBackground()).toBe(4);
  expect(await s.backfillBackground()).toBe(0);
  expect(new Set((await list({ kind: 'background' })).map((r) => r.id))).toEqual(new Set(hidden));
  expect(await s.restore(detached.id)).toEqual(raw);
});

test('empty HTTP 200 streams remain visible in process and do not mask a successful retry', async () => {
  const s = store();
  const scope = { thread: 'thread', turn: 'one' };
  const e = envelope([user('ask')], '', scope);
  e.report.response = { status: 200, stream: true, truncated: false, events: [] };
  const { id } = await s.ingest(Buffer.from(JSON.stringify(e)));
  const cid = (await row(s, id)).conversation_id!;
  const current = async () => (await interactions(s, cid, new URLSearchParams())).interactions[0]!;
  expect(await current()).toMatchObject({ partial: true, failed: false, hasProcess: true });
  expect((await requests(s, new URLSearchParams())).rows[0]).toMatchObject({
    partial: true,
    failed: false,
    truncated: false,
  });
  const steps = async () =>
    (
      await interactionSteps(
        s,
        cid,
        new URLSearchParams({ interaction: String((await current()).id) }),
      )
    ).fragments;
  expect((await steps()).find((f) => f.type === 'turn')).toMatchObject({
    turn: { partial: true, failed: false },
  });
  await put(s, [user('ask')], 'answer', scope);
  expect((await current()).partial).toBeFalsy();
  expect((await current()).hasProcess).toBe(true);
  expect((await steps()).filter((f) => f.type === 'turn')).toHaveLength(2);
});

test('truncation is distinct from an interrupted response and exposes surviving tool arguments', async () => {
  const s = store();
  const e = envelope([user('ask')]);
  e.report.response = {
    status: 200,
    stream: true,
    truncated: true,
    events: [
      {
        type: 'response.output_item.added',
        output_index: 0,
        item: { type: 'custom_tool_call', name: 'patch', id: 'a', call_id: 'b', input: '' },
      },
      { type: 'response.custom_tool_call_input.delta', item_id: 'a', delta: 'patch fragment' },
    ],
  };
  const { id } = await s.ingest(Buffer.from(JSON.stringify(e)));
  const cid = (await row(s, id)).conversation_id!;
  const summary = (await interactions(s, cid, new URLSearchParams())).interactions[0]!;
  expect(summary.partial).toBeFalsy();
  expect((await requests(s, new URLSearchParams())).rows[0]?.partial).toBeFalsy();
  const steps = (
    await interactionSteps(s, cid, new URLSearchParams({ interaction: String(summary.id) }))
  ).fragments;
  expect(steps.find((f) => f.type === 'turn')).toMatchObject({ turn: { truncated: true } });
  expect(steps.find((f) => f.type === 'message' && f.kind === 'tool_call')).toMatchObject({
    name: 'patch',
    partial: true,
  });
  expect(steps).toContainEqual(expect.objectContaining({ type: 'chunk', text: 'patch fragment' }));
});

test('the cost of a new turn tracks stored messages, not the entire input history', async () => {
  const s = store();
  const history = [];
  for (let i = 1; i <= 20; i++) {
    history.push(user(('question ' + i).padEnd(1000, 'x')));
    const reply = 'reply ' + i;
    await put(s, history, reply);
    history.push(assistant(reply));
  }
  const rows = await s.db
    .query<{
      archive_bytes: number;
      bytes: number;
      messages: number;
    }>(`SELECT r.archive_bytes,s.bytes,
   (SELECT count(*) FROM interaction_messages m WHERE m.request_id=r.id) messages
   FROM requests r JOIN archive_request_sizes s ON r.id=s.request_id ORDER BY r.id`)
    .all();
  expect(rows.every((r) => r.archive_bytes === r.bytes && r.messages === 2)).toBe(true);
  expect(rows.at(-1)!.bytes - rows[0]!.bytes).toBeLessThan(4000);
  const totals = await s.db
    .query(`SELECT (SELECT sum(archive_bytes) FROM requests)+
  (SELECT sum(128+octet_length(compressed)) FROM objects WHERE refcount>0) AS total`)
    .get();
  expect(Number(totals!.total)).toBe((await s.metrics()).allocated);
});
