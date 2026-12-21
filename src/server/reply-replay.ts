import type { Envelope } from '../contracts';
import { hash } from './codec';
import type { Database } from './database';
import { normalizeEnvelope } from './normalize';
import type { NormalizedMessage, NormalizedRequest } from './normalize/types';
import { projectionJson } from './pg-text';
import { interactionPreview } from './reply-reading';

interface Observation {
  request_id: number;
  side: 'input' | 'output';
  message_index: number;
  scope: string;
  digest: string | null;
  replayable: number;
}

// The gateway's request start survives upload reordering. Use ledger receipt order when
// one report has no start time. Never use a copy in the same request as a witness.
const follows = `w.request_id!=o.request_id AND
  CASE WHEN o.started_at IS NOT NULL AND w.started_at IS NOT NULL
    THEN w.started_at>o.started_at
    ELSE (w.received_at,w.request_id)>(o.received_at,o.request_id)
  END`;

function hasReplyIdentity(message: NormalizedMessage): boolean {
  const { itemIdHash, responsePhase } = message;
  return Boolean(
    itemIdHash &&
      message.wireItemType === 'message' &&
      message.role === 'assistant' &&
      (responsePhase === 'final_answer' || responsePhase === 'partial_answer'),
  );
}

function* observations(normalized: NormalizedRequest) {
  for (const message of normalized.input)
    if (message.declaredComplete && hasReplyIdentity(message)) yield message;
  if (normalized.requestKind !== 'compaction')
    for (const message of normalized.output) if (hasReplyIdentity(message)) yield message;
}

function replayable(message: NormalizedMessage): boolean {
  return (
    message.side === 'output' &&
    !message.completed &&
    message.replayParts?.some((part) => part.text.trim().length) === true
  );
}

function confirms(origin: NormalizedMessage, witness: NormalizedMessage): boolean {
  const observed = origin.replayParts;
  const history = witness.replayParts;
  return Boolean(
    observed &&
      history &&
      observed.every(({ kind, text, complete }, index) => {
        const candidate = history[index];
        return (
          candidate?.kind === kind &&
          (complete ? candidate.text === text : candidate.text.startsWith(text))
        );
      }),
  );
}

export async function indexReplyReplay(
  db: Database,
  id: number,
  normalized: NormalizedRequest,
  restore: (id: number) => Promise<Uint8Array>,
) {
  const threadKey = normalized.identity?.threadKey;
  if (normalized.protocol !== 'openai_responses' || !threadKey) return;
  const insert = db.query(`INSERT INTO reply_replay_observations VALUES(?,?,?,?,?,?,?,?)`);
  let receivedAt: number | undefined;
  const scopes = new Set<string>();
  for (const message of observations(normalized)) {
    const scope = hash(
      JSON.stringify([threadKey, message.itemIdHash, message.role, message.responsePhase]),
    );
    scopes.add(scope);
    receivedAt ??= (await db
      .query<{ received_at: number }, [number]>('SELECT received_at FROM requests WHERE id=?')
      .get(id))!.received_at;
    const digest =
      message.side === 'output'
        ? null
        : hash(
            JSON.stringify(
              message.replayParts?.map(({ kind, text }) => [kind, text]) ?? [
                'non-text',
                message.itemHash,
              ],
            ),
          );
    await insert.run(
      id,
      message.side,
      message.index,
      scope,
      digest,
      replayable(message) ? 1 : 0,
      normalized.startedAt,
      receivedAt,
    );
  }
  await refreshProofs(db, scopes, restore, { id, normalized });
}

export async function removeReplyReplay(
  db: Database,
  id: number,
  restore: (id: number) => Promise<Uint8Array>,
) {
  const affected = await db
    .query<{ scope: string }, [number]>(
      'DELETE FROM reply_replay_observations WHERE request_id=? RETURNING scope',
    )
    .all(id);
  await refreshProofs(db, new Set(affected.map(({ scope }) => scope)), restore);
}

const laterWitnesses = `FROM reply_replay_observations w
  JOIN reply_replay_observations o ON o.scope=w.scope
  WHERE w.side='input' AND o.side='output' AND o.request_id=? AND o.message_index=? AND ${follows}`;

async function refreshProofs(
  db: Database,
  scopes: Set<string>,
  restore: (id: number) => Promise<Uint8Array>,
  incoming?: { id: number; normalized: NormalizedRequest },
) {
  let restored: { id: number; normalized: NormalizedRequest } | undefined;
  async function archived(row: Observation) {
    if (incoming?.id === row.request_id) return incoming.normalized[row.side][row.message_index];
    if (restored?.id !== row.request_id) {
      const envelope = JSON.parse(
        new TextDecoder('utf-8', { fatal: true }).decode(await restore(row.request_id)),
      ) as Envelope;
      restored = { id: row.request_id, normalized: normalizeEnvelope(envelope) };
    }
    return restored.normalized[row.side][row.message_index];
  }
  for (const scope of scopes) {
    const origins = await db
      .query<Observation, [string]>(
        "SELECT * FROM reply_replay_observations WHERE scope=? AND side='output' LIMIT 2",
      )
      .all(scope);
    const origin = origins[0];
    if (origins.length !== 1 || !origin?.replayable) continue;
    const { request_id: id, message_index: index } = origin;
    const witness = await db
      .query<Observation, [number, number]>(`SELECT w.* ${laterWitnesses} LIMIT 1`)
      .get(id, index);
    if (
      !witness?.digest ||
      (await db
        .query(
          `SELECT 1 FROM reply_replay_proofs WHERE request_id=? AND message_index=? AND digest=?`,
        )
        .get(id, index, witness.digest)) ||
      (await db
        .query(`SELECT 1 ${laterWitnesses} AND w.digest!=? LIMIT 1`)
        .get(id, index, witness.digest))
    )
      continue;
    const original = await archived(origin);
    const later = await archived(witness);
    if (original && later && confirms(original, later))
      await db
        .query(`INSERT INTO reply_replay_proofs(request_id,message_index,digest,preview_json)
        VALUES(?,?,?,?)`)
        .run(id, index, witness.digest, projectionJson(interactionPreview(later)));
  }
}

interface ReplyReplaySource {
  request_id: number;
  message_index: number;
  digest: string;
  preview_json: string;
  host_request_id: string;
}

export async function replyReplaySource(
  db: Database,
  id: number,
  index: number,
): Promise<ReplyReplaySource | null> {
  return await db
    .query<ReplyReplaySource, [number, number]>(`
    SELECT w.request_id,w.message_index,w.digest,p.preview_json,r.host_request_id
    FROM reply_replay_observations o
    JOIN reply_replay_proofs p ON p.request_id=o.request_id AND p.message_index=o.message_index
    JOIN reply_replay_observations w ON w.scope=o.scope AND w.side='input' AND w.digest=p.digest
    JOIN requests r ON r.id=w.request_id
    WHERE o.request_id=? AND o.message_index=? AND o.side='output' AND ${follows}
    AND NOT EXISTS (
      SELECT 1 FROM reply_replay_observations competing_origin
      WHERE competing_origin.scope=o.scope AND competing_origin.side='output'
      AND (competing_origin.request_id,competing_origin.message_index)!=(o.request_id,o.message_index)
    )
    AND NOT EXISTS (
      SELECT 1 FROM reply_replay_observations w
      WHERE w.scope=o.scope AND w.side='input' AND w.digest!=p.digest AND ${follows}
    )
    ORDER BY w.received_at,w.request_id,w.message_index LIMIT 1
  `)
    .get(id, index);
}
