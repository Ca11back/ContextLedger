import type { Database } from './database';

/**
 * An input replay belongs to its first retained interaction, even when that
 * interaction is outside the filter. Rank narrow keys before applying the
 * filter, and read the JSON only for the winning message in each conversation.
 */
export function retainedPromptsSql(ids: number[], requestWhere: string) {
  // Message-less steps still affect the clock used for the entire group.
  return `
    WITH steps AS (
      SELECT s.conversation_id,s.request_id,s.turn_index,s.group_id,g.first_turn,
             r.audit_at,r.report_started_at,(TRUE ${requestWhere}) AS matches,
             bool_and(r.report_started_at IS NOT NULL) OVER (PARTITION BY s.group_id) AS use_starts
      FROM interaction_steps s JOIN interaction_groups g ON g.id=s.group_id
      JOIN requests r ON r.id=s.request_id
      WHERE s.conversation_id IN (${ids.map(() => '?').join(',')})
    ), ranked AS (
      SELECT s.conversation_id,s.request_id,s.audit_at,s.matches,m.message_index,m.input_key,
             row_number() OVER (
               PARTITION BY s.conversation_id,m.input_key
               ORDER BY s.first_turn,s.group_id,CASE WHEN s.use_starts THEN s.report_started_at END,
                        s.turn_index,m.message_index
             ) AS occurrence
      FROM steps s JOIN interaction_messages m ON m.request_id=s.request_id
      WHERE m.side='input' AND m.kind='prompt'
    )
    SELECT conversation_id,request_id,message_index,audit_at FROM ranked
    WHERE matches AND (input_key IS NULL OR occurrence=1)`;
}

export async function conversationPreviews(
  db: Database,
  ids: number[],
  requestWhere: string,
  args: (string | number | null)[],
) {
  const previews = new Map<number, string | null>();
  if (!ids.length) return previews;
  const rows = await db
    .query<{ conversation_id: number; preview: string | null }>(
      `
    WITH latest AS MATERIALIZED (
      SELECT DISTINCT ON (conversation_id) conversation_id,request_id,message_index
      FROM (${retainedPromptsSql(ids, requestWhere)}) retained
      ORDER BY conversation_id,audit_at DESC,request_id DESC,message_index DESC
    )
    SELECT l.conversation_id,substr(coalesce(nullif(trim(m.preview_json::json->>'text'),''),
           m.preview_json::json->'media'->>'label'),1,180) AS preview
    FROM latest l JOIN interaction_messages m
      ON m.request_id=l.request_id AND m.side='input' AND m.message_index=l.message_index
  `,
      'conversation_previews',
    )
    .all(...args, ...ids);
  for (const row of rows) previews.set(row.conversation_id, row.preview);
  return previews;
}
