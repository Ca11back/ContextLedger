import { expect, spyOn, test } from 'bun:test';
import { SQL } from 'bun';
import { archivedCostSql } from '../src/server/archived-cost';
import { fixtureUrl, TestDatabase } from './support/postgres';

test('PostgreSQL reuses its schema and rolls back an interrupted archive write', async () => {
  const url = fixtureUrl();
  const db = new TestDatabase(url);
  await db.ready();
  const reopened = new TestDatabase(url);
  await reopened.ready();
  expect(await db.query('SELECT version FROM ledger_migrations ORDER BY version').values()).toEqual(
    [[1], [2], [3], [4]],
  );
  await expect(
    db.transaction(async () => {
      await db
        .query('INSERT INTO objects(hash,length,compressed,refcount) VALUES(?,?,?,1)')
        .run(Buffer.alloc(32), 1, Buffer.from('x'));
      expect(await db.query('SELECT objects FROM archive_usage').values()).toEqual([[1]]);
      throw new Error('rollback');
    }),
  ).rejects.toThrow('rollback');
  expect(await reopened.query('SELECT objects,allocated FROM archive_usage').values()).toEqual([
    [0, 0],
  ]);
});
test('aborting a slow dashboard query releases the reader without interrupting ingestion', async () => {
  const db = new TestDatabase(fixtureUrl());
  await db.ready();
  const controller = new AbortController();
  const slow = db
    .read(controller.signal, () => db.query('SELECT pg_sleep(3)').get())
    .catch((error: unknown) => error);
  await Bun.sleep(50);
  const writer = await db.transaction(() =>
    db.query("SELECT current_setting('statement_timeout') AS timeout").get(),
  );
  expect(writer).toEqual({ timeout: '30s' });
  controller.abort();
  expect(await slow).toMatchObject({ errno: '57014' });
  expect(await db.query("SELECT current_setting('statement_timeout') AS timeout").get()).toEqual({
    timeout: '15s',
  });
});

test('USD sums retain decimal precision until the API conversion', async () => {
  const db = new TestDatabase(fixtureUrl());
  const row = await db
    .query(`SELECT ${archivedCostSql('quota', 'usd')}
    FROM (VALUES (1,0.1::numeric),(1,0.2::numeric)) t(quota,usd)`)
    .get();
  expect(row).toMatchObject({ usdTotal: 0.3, quotaTotal: 2 });
});

test('v1 archives are remeasured in place with the same charges as new writes', async () => {
  const url = fixtureUrl();
  const sql = new SQL(url);
  try {
    const schema = new URL(url).searchParams.get('search_path')!;
    await sql`CREATE SCHEMA ${sql(schema)}`;
    await sql.unsafe(await Bun.file('migrations/001_archive.sql').text()).simple();
    await sql`CREATE TABLE ledger_migrations(version integer PRIMARY KEY)`;
    await sql`INSERT INTO ledger_migrations VALUES(1)`;
    await sql`INSERT INTO requests(received_at,source,upload_id,host_request_id,model,channel,user_label,token_label,outcome,truncated,media,body_hash,body_length,storage_mode,archive_bytes) VALUES(1,'src','up','req','m','','u','k','ok',0,0,'digest',1,'whole_zstd',9000000)`;
    await sql`INSERT INTO request_payloads VALUES(1,'x')`;
    await sql`INSERT INTO objects(hash,length,compressed,refcount) VALUES(${Buffer.alloc(32)},1,'y',2)`;
  } finally {
    await sql.close();
  }
  const db = new TestDatabase(url);
  await db.ready();
  expect(
    await db
      .query(
        `SELECT r.archive_bytes=s.bytes AND s.bytes<9000000 AND allocated=s.bytes+129 AS correct,records,objects,octet_length(payload) AS length FROM requests r JOIN request_payloads p ON p.request_id=r.id JOIN archive_request_sizes s USING(request_id) CROSS JOIN archive_usage`,
      )
      .get(),
  ).toEqual({ correct: true, records: 1, objects: 1, length: 1 });
});

test('v2 migration extracts input keys, retaining text, media and keyless messages', async () => {
  const url = fixtureUrl();
  const sql = new SQL(url);
  try {
    const schema = new URL(url).searchParams.get('search_path')!;
    await sql`CREATE SCHEMA ${sql(schema)}`;
    for (const file of ['001_archive', '002_retention'])
      await sql.unsafe(await Bun.file(`migrations/${file}.sql`).text()).simple();
    await sql`CREATE TABLE ledger_migrations(version integer PRIMARY KEY)`;
    await sql`INSERT INTO ledger_migrations VALUES (1),(2)`;
    await sql`INSERT INTO conversations(source,protocol,title,first_at,last_at) VALUES('demo','openai','test',1,1)`;
    await sql`INSERT INTO requests(received_at,source,upload_id,host_request_id,model,channel,user_label,token_label,outcome,truncated,media,body_hash,body_length,storage_mode,conversation_id,turn_index) VALUES (1,'src','upload','r','m','','u','k','ok',0,0,'digest',1,'whole_zstd',1,1)`;
    await sql`INSERT INTO interaction_groups VALUES (1,1,'group',1)`;
    await sql`INSERT INTO interaction_steps VALUES (1,1,1,1)`;
    await sql`INSERT INTO interaction_messages VALUES
      (1,'input',0,'prompt','{"inputKey":"key","text":"hello","media":{"label":"图片"}}',0),
      (1,'input',1,'prompt','{"text":"no key"}',0),
      (1,'output',0,'answer','{"text":"response"}',1)`;
  } finally {
    await sql.close();
  }
  const db = new TestDatabase(url);
  expect(
    await db
      .query(
        `SELECT input_key, preview_json::json->>'text', preview_json::json->'media'->>'label' AS media,preview_json::json->>'inputKey' AS legacy FROM interaction_messages ORDER BY side,message_index`,
      )
      .values(),
  ).toEqual([
    ['key', 'hello', '图片', null],
    [null, 'no key', null, null],
    [null, 'response', null, null],
  ]);
});

test('slow reads, writes and simple scripts log labels without SQL or values', async () => {
  const db = new TestDatabase(fixtureUrl());
  await db.ready();
  const messages: string[] = [];
  const warn = spyOn(console, 'warn').mockImplementation((message) => messages.push(message));
  try {
    await db.read(
      new AbortController().signal,
      () => db.query('SELECT ?::text,pg_sleep(0.51)').get('private-input'),
      'detail',
    );
    await db.transaction(async () => {
      await db.query('UPDATE archive_usage SET records=records FROM pg_sleep(0.51)').run();
      await db.exec("DELETE FROM uploads WHERE false; SELECT pg_sleep(0.51), 'private-script'");
    }, 'storage_maintenance');
  } finally {
    warn.mockRestore();
  }
  expect(messages.map((line) => JSON.parse(line))).toEqual([
    { event: 'slow_query', duration_ms: expect.any(Number), name: 'detail', operation: 'SELECT' },
    {
      event: 'slow_query',
      duration_ms: expect.any(Number),
      name: 'storage_maintenance',
      operation: 'UPDATE',
    },
    {
      event: 'slow_query',
      duration_ms: expect.any(Number),
      name: 'storage_maintenance',
      operation: 'DELETE',
    },
  ]);
});
