import type { PreparedObject } from './codec';
import type { Database, Parameter } from './database';
import { LedgerError } from './errors';

export interface StoredObject extends PreparedObject {
  codec: string;
  refcount: number;
}

export function hashBytes(hex: string) {
  return Buffer.from(hex, 'hex');
}

export async function loadObjects(db: Database, hashes: Iterable<string>) {
  const keys = Array.from(new Set(hashes), hashBytes);
  if (!keys.length) return new Map<string, StoredObject>();
  const rows = await db
    .query<StoredObject>(`SELECT encode(hash,'hex') AS hash,length,compressed,codec,refcount
    FROM objects WHERE hash IN (${keys.map(() => '?')})`)
    .all(...keys);
  return new Map(rows.map((o) => [o.hash, o]));
}

export async function writeObjects(
  db: Database,
  items: PreparedObject[],
  pinOnly: boolean,
  shared: string[] = [],
) {
  if (shared.length) {
    // Reuse verified chunks by digest. Retention may have removed some since preparation.
    const rows = await db
      .query<{ hash: string }>(`UPDATE objects SET refcount=refcount+1
      WHERE hash IN (${shared.map(() => '?')}) RETURNING encode(hash,'hex') AS hash`)
      .all(...shared.map(hashBytes));
    const claimed = new Set(rows.map((r) => r.hash));
    items = items.filter((item) => !claimed.has(item.hash));
  }
  if (!items.length) return 0;
  const args: Parameter[] = [];
  const values = items.map((item) => {
    args.push(hashBytes(item.hash), item.length, item.compressed);
    return pinOnly ? '(?,?,?,0)' : '(?,?,?,1)';
  });
  const conflict = pinOnly
    ? 'DO NOTHING'
    : `DO UPDATE SET refcount=objects.refcount+1
    WHERE objects.length=excluded.length AND objects.codec=excluded.codec`;
  const { changes } = await db
    .query(`INSERT INTO objects(hash,length,compressed,refcount)
    VALUES ${values} ON CONFLICT(hash) ${conflict}`)
    .run(...args);
  if (!pinOnly && changes !== items.length) throw new LedgerError(500, 'object_integrity_error');
  return changes;
}
