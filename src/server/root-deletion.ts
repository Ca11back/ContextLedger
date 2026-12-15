import type { Database } from 'bun:sqlite';
import type { RecordMeta } from '../contracts';
import { decodeParts } from './codec';
import { LedgerError } from './errors';
import { type AuditDeletion, retainAuditDeletion } from './gateway-audit-storage';

type DeletionRoot = AuditDeletion &
  Pick<RecordMeta, 'storage_mode'> & {
    payload: Uint8Array;
  };

/** Remove the archive inside the caller's root transaction. Other roots and pins still protect shared bytes. */
export function deleteRequestRoot(
  db: Database,
  id: number,
  removeIndexes?: (id: number) => void,
  retention?: { reason: 'age' | 'space'; now: number },
) {
  const root = db
    .query<DeletionRoot, [number]>(
      'SELECT source,storage_mode,payload,host_request_id,user_id,token_id FROM requests WHERE id=?',
    )
    .get(id);
  if (!root) return;
  const refs =
    root.storage_mode === 'item_cas'
      ? new Set(decodeParts(root.payload).flatMap((p) => ('hash' in p ? [p.hash] : [])))
      : new Set<string>();
  removeIndexes?.(id);
  for (const ref of refs) {
    const changed = db
      .query<{ refcount: number }, [string]>(
        'UPDATE objects SET refcount=refcount-1 WHERE hash=? AND refcount>0 RETURNING refcount',
      )
      .get(ref);
    if (!changed) throw new LedgerError(500, 'refcount_integrity_error');
    if (changed.refcount === 0)
      db.query(
        'DELETE FROM objects WHERE hash=? AND NOT EXISTS(SELECT 1 FROM pending_pins WHERE hash=objects.hash)',
      ).run(ref);
  }
  const deleted = db.query('DELETE FROM requests WHERE id=?').run(id);
  if (deleted.changes === 1 && retention)
    retainAuditDeletion(db, root, retention.reason, retention.now);
}
