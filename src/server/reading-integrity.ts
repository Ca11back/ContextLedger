import type { Database } from './database';
import { LedgerError } from './errors';

export async function assertReadingMembership(db: Database) {
  if (
    await db
      .query(`SELECT 1 FROM requests r LEFT JOIN threads t ON t.thread_key=r.thread_key
    LEFT JOIN interaction_steps s ON s.request_id=r.id
    LEFT JOIN interaction_groups g ON g.id=s.group_id
    WHERE (r.request_kind='prewarm' AND (r.conversation_id IS NOT NULL OR s.request_id IS NOT NULL))
      OR (r.turn_key IS NOT NULL AND r.request_kind!='prewarm' AND (
        t.primary_conversation_id IS NULL OR t.primary_conversation_id IS DISTINCT FROM r.conversation_id
        OR g.group_key IS DISTINCT FROM r.turn_key
      )) LIMIT 1`)
      .get()
  )
    throw new LedgerError(500, 'reading_membership_integrity_error');
}
