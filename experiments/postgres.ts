import { SQL } from 'bun';
import { Ledger } from '../src/server/storage';

export async function withArchive<T>(run: (store: Ledger) => Promise<T>) {
  const database = process.env.LEDGER_TEST_DATABASE_URL;
  if (!database) throw new Error('Set LEDGER_TEST_DATABASE_URL to run synthetic benchmarks');
  const admin = new SQL(database);
  const schema = 'bench_' + crypto.randomUUID().replaceAll('-', '');
  const url = new URL(database);
  url.searchParams.set('search_path', schema);
  const store = new Ledger({
    database: url.href,
    maxStorageBytes: 1024 ** 3,
    reserveBytes: 8 * 1024 ** 2,
    maxBodyBytes: 16 * 1024 ** 2,
    adminUser: 'admin',
    adminPassword: 'synthetic-admin-password',
    ingestToken: 'synthetic-ingest-token-12345678',
    source: 'synthetic',
    maintenanceMs: 30000,
  });
  try {
    await admin`CREATE SCHEMA ${admin(schema)}`;
    await store.db.ready();
    return await run(store);
  } finally {
    await store.close();
    await admin`DROP SCHEMA IF EXISTS ${admin(schema)} CASCADE`;
    await admin.close();
  }
}
