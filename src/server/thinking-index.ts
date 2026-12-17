import type { Database } from 'bun:sqlite';
import type { Envelope } from '../contracts';
import type { RequestThinking } from '../conversation-contracts';
import { requestThinking } from './request-thinking';

// A sparse projection of retained evidence. Installing this on an existing ledger
// never scans its archives. Backfill explicitly with the collector stopped.
export function installThinkingIndex(db: Database) {
  db.exec(`CREATE TABLE IF NOT EXISTS request_thinking(
    request_id INTEGER PRIMARY KEY REFERENCES requests(id) ON DELETE CASCADE,
    settings TEXT NOT NULL
  )`);
}

export function thinkingJson(envelope: Envelope) {
  const settings = requestThinking(envelope);
  return Object.keys(settings).length ? JSON.stringify(settings) : null;
}

export function indexThinking(db: Database, id: number, settings: string | null) {
  if (settings !== null)
    db.query('INSERT INTO request_thinking(request_id,settings) VALUES(?,?)').run(id, settings);
}

export const thinkingColumn =
  '(SELECT settings FROM request_thinking WHERE request_id=r.id) AS thinking_json';

export function thinkingView(row: { thinking_json: string | null }): {
  thinking?: RequestThinking;
} {
  return row.thinking_json ? { thinking: JSON.parse(row.thinking_json) } : {};
}
