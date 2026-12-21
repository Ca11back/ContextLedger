import type { RecordMeta } from '../contracts';
import { decodeParts } from './codec';
import type { Database } from './database';
import { LedgerError } from './errors';
import { type AuditDeletion, retainAuditDeletion } from './gateway-audit-storage';
import { hashBytes } from './objects';

type DeletionRoot = AuditDeletion &
  Pick<RecordMeta, 'storage_mode'> & {
    payload: Uint8Array;
  };

/** Remove the archive inside the caller's root transaction. Other roots and pins still protect shared bytes. */
export async function deleteRequestRoot(
  db: Database,
  id: number,
  removeIndexes?: (id: number) => Promise<void>,
  retention?: { reason: 'age' | 'space'; now: number },
) {
  const root = await db
    .query<DeletionRoot, [number]>(
      'SELECT source,storage_mode,payload,host_request_id,user_id,token_id FROM requests JOIN request_payloads ON request_id=id WHERE id=?',
    )
    .get(id);
  if (!root) {
    if (await db.query('SELECT 1 FROM requests WHERE id=?').get(id))
      throw new LedgerError(500, 'manifest_integrity_error');
    return;
  }
  const refs =
    root.storage_mode === 'item_cas'
      ? new Set(decodeParts(root.payload).flatMap((p) => ('hash' in p ? [p.hash] : [])))
      : new Set<string>();
  await removeIndexes?.(id);
  if (refs.size) {
    const keys = Array.from(refs, hashBytes);
    const set = keys.map(() => '?').join(',');
    const changed = await db
      .query(`UPDATE objects SET refcount=refcount-1 WHERE hash IN (${set}) AND refcount>0`)
      .run(...keys);
    if (changed.changes !== refs.size) throw new LedgerError(500, 'refcount_integrity_error');
    await db
      .query(
        `DELETE FROM objects WHERE hash IN (${set}) AND refcount=0 AND NOT EXISTS(SELECT 1 FROM pending_pins WHERE hash=objects.hash)`,
      )
      .run(...keys);
  }
  const deleted = await db.query('DELETE FROM requests WHERE id=?').run(id);
  if (deleted.changes === 1 && retention)
    await retainAuditDeletion(db, root, retention.reason, retention.now);
}
