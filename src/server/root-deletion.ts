import type { Database } from 'bun:sqlite';
import type { RecordMeta } from '../contracts';
import { decodeParts } from './codec';
import { LedgerError } from './errors';
import { type AuditDeletion, retainAuditDeletion } from './gateway-audit-storage';

type DeletionRoot = AuditDeletion &
  Pick<RecordMeta, 'upload_id' | 'storage_mode'> & {
    payload: Uint8Array;
  };

/** Remove the archive inside the caller's root transaction. Other roots and pins still protect shared bytes. */
export function deleteRequestRoot(
  db: Database,
  id: number,
  removeIndexes?: (id: number) => void,
  purgeReceipt = false,
  retention?: { reason: 'age' | 'space'; now: number },
) {
  const root = db
    .query<DeletionRoot, [number]>(
      'SELECT source,upload_id,storage_mode,payload,host_request_id,user_id,token_id FROM requests WHERE id=?',
    )
    .get(id);
  if (!root) return;
  const refs =
    root.storage_mode === 'item_cas'
      ? new Set(decodeParts(root.payload).flatMap((p) => ('hash' in p ? [p.hash] : [])))
      : new Set<string>();
  removeIndexes?.(id);
  if (purgeReceipt) {
    const uploads = db
      .query<{ upload_id: string }, [string, string, number]>(
        'SELECT upload_id FROM uploads WHERE source=? AND (upload_id=? OR record_id=?)',
      )
      .all(root.source, root.upload_id, id);
    for (const { upload_id } of uploads) {
      db.query(`DELETE FROM objects WHERE refcount=0 AND hash IN (
        SELECT hash FROM pending_pins WHERE upload_id=?
      ) AND NOT EXISTS (SELECT 1 FROM pending_pins p WHERE p.hash=objects.hash AND p.upload_id!=?)`).run(
        upload_id,
        upload_id,
      );
      db.query('DELETE FROM uploads WHERE upload_id=?').run(upload_id);
    }
  }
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
  if (deleted.changes === 1) {
    if (purgeReceipt) retainAuditDeletion(db, root, 'purge', 0);
    else if (retention) retainAuditDeletion(db, root, retention.reason, retention.now);
  }
}

/** The schema migration has already corrected membership and counters for these verified roots. */
export function purgeConfirmedPrewarms(db: Database) {
  db.exec(`UPDATE requests SET parent_id=NULL,link_rule=NULL,parent_coverage=0
    WHERE parent_id IN (SELECT id FROM requests WHERE codex_prewarm=1)`);
  const rows = db.query<{ id: number }, []>('SELECT id FROM requests WHERE codex_prewarm=1').all();
  for (const { id } of rows) deleteRequestRoot(db, id, undefined, true);
}
