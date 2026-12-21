import type { Envelope } from '../contracts';
import type { RequestThinking } from '../conversation-contracts';
import type { Database } from './database';
import { requestThinking } from './request-thinking';

export function thinkingJson(envelope: Envelope) {
  const settings = requestThinking(envelope);
  return Object.keys(settings).length ? JSON.stringify(settings) : null;
}

export async function indexThinking(db: Database, id: number, settings: string | null) {
  if (settings !== null)
    await db
      .query('INSERT INTO request_thinking(request_id,settings) VALUES(?,?)')
      .run(id, settings);
}

export const thinkingColumn =
  '(SELECT settings FROM request_thinking WHERE request_id=r.id) AS thinking_json';

export function thinkingView(row: { thinking_json: string | null }): {
  thinking?: RequestThinking;
} {
  return row.thinking_json ? { thinking: JSON.parse(row.thinking_json) } : {};
}
