import { afterEach } from 'bun:test';
import { SQL } from 'bun';
import type { Config } from '../../src/server/config';
import { Database } from '../../src/server/database';
import { Ledger as Archive } from '../../src/server/storage';

const schemas = new Map<string, string>();
const opened = new Set<Database>();
function url() {
  const value = process.env.LEDGER_TEST_DATABASE_URL;
  if (!value)
    throw new Error('Set LEDGER_TEST_DATABASE_URL to a disposable PostgreSQL test database');
  return new URL(value);
}
export function fixtureUrl(name = crypto.randomUUID() as string) {
  const connection = url();
  let schema = schemas.get(name);
  if (!schema) {
    schema = 'cl_test_' + crypto.randomUUID().replaceAll('-', '');
    schemas.set(name, schema);
  }
  connection.searchParams.set('search_path', schema);
  return connection.href;
}
export class TestDatabase extends Database {
  private setup?: Promise<void>;
  constructor(readonly connection: string) {
    super(connection);
    opened.add(this);
  }
  override ready() {
    this.setup ??= this.prepare();
    return this.setup;
  }
  private async prepare() {
    const sql = new SQL(this.connection);
    try {
      const schema = new URL(this.connection).searchParams.get('search_path')!;
      await sql`CREATE SCHEMA IF NOT EXISTS ${sql(schema)}`;
    } finally {
      await sql.close();
    }
    await super.ready();
  }
  override async close() {
    opened.delete(this);
    await super.close();
  }
}
export class Ledger extends Archive {
  constructor(config: Config) {
    const connection = fixtureUrl(config.database === 'isolated' ? undefined : config.database);
    super(config, new TestDatabase(connection));
  }
}
afterEach(async () => {
  await Promise.all(Array.from(opened, (d) => d.close()));
  if (!schemas.size) return;
  const sql = new SQL(url().href);
  try {
    for (const schema of schemas.values()) await sql`DROP SCHEMA IF EXISTS ${sql(schema)} CASCADE`;
  } finally {
    schemas.clear();
    await sql.close();
  }
});
