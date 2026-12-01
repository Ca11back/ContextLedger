import type { Database } from 'bun:sqlite';
import type { Envelope } from '../contracts';
import { hash } from './codec';
import { normalizeEnvelope } from './normalize';
import type { NormalizedMessage, NormalizedRequest } from './normalize/types';
import { interactionPreview, interactionText, readingPreviewLimit } from './reply-reading';

export const replyReplayTables = ['reply_replay_observations', 'reply_replay_proofs'] as const;

export function installReplyReplaySchema(db: Database) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS reply_replay_observations (
      request_id INTEGER NOT NULL REFERENCES interaction_steps(request_id) ON DELETE CASCADE,
      side TEXT NOT NULL CHECK(side IN ('input','output')),
      message_index INTEGER NOT NULL,
      scope TEXT NOT NULL,
      digest TEXT,
      replayable INTEGER NOT NULL CHECK(replayable IN (0,1)),
      started_at INTEGER,
      received_at INTEGER NOT NULL,
      PRIMARY KEY(request_id,side,message_index),
      CHECK((side='input')=(digest IS NOT NULL)),
      CHECK(side='output' OR replayable=0)
    ) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS reply_replay_scope ON reply_replay_observations(scope,side,digest,received_at,request_id);
    CREATE TABLE IF NOT EXISTS reply_replay_proofs (
      request_id INTEGER NOT NULL,
      side TEXT NOT NULL DEFAULT 'output' CHECK(side='output'),
      message_index INTEGER NOT NULL,
      digest TEXT NOT NULL,
      preview_json TEXT NOT NULL,
      PRIMARY KEY(request_id,message_index,digest),
      FOREIGN KEY(request_id,side,message_index)
        REFERENCES reply_replay_observations(request_id,side,message_index) ON DELETE CASCADE
    ) WITHOUT ROWID;
    CREATE TRIGGER IF NOT EXISTS reply_replay_prune_proofs
    AFTER DELETE ON reply_replay_observations WHEN OLD.side='input'
    BEGIN
      DELETE FROM reply_replay_proofs
      WHERE digest=OLD.digest AND (request_id,message_index) IN (
        SELECT o.request_id,o.message_index FROM reply_replay_observations o
        WHERE o.scope=OLD.scope AND o.side='output' AND NOT EXISTS (
          SELECT 1 FROM reply_replay_observations w WHERE w.scope=o.scope
          AND w.side='input' AND w.digest=OLD.digest AND ${follows}
        )
      );
    END;
  `);
}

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
    if (message.responsesCompletedStatus && hasReplyIdentity(message)) yield message;
  if (!normalized.codexCompaction)
    for (const message of normalized.output) if (hasReplyIdentity(message)) yield message;
}

function replayable(message: NormalizedMessage): boolean {
  return (
    message.side === 'output' &&
    !message.completed &&
    message.responsesTextParts?.some((part) => part.text.trim().length) === true
  );
}

export function replyReplayProjectionCost(normalized: NormalizedRequest): number {
  if (normalized.protocol !== 'openai_responses' || !normalized.identity?.threadKey) return 0;
  let bytes = 0;
  for (const message of observations(normalized)) {
    // One observation with two B-tree entries. A change can create at most one
    // proof per scope and its preview can take six bytes per UTF-16 code unit.
    bytes += 768;
    if (replayable(message)) bytes += 256 + readingPreviewLimit * 6;
    else if (message.side === 'input' && message.responsesTextParts)
      bytes += 256 + Math.min(interactionText(message).length, readingPreviewLimit) * 6;
  }
  return bytes;
}

function confirms(origin: NormalizedMessage, witness: NormalizedMessage): boolean {
  const observed = origin.responsesTextParts;
  const history = witness.responsesTextParts;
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

export function indexReplyReplay(
  db: Database,
  id: number,
  normalized: NormalizedRequest,
  restore: (id: number) => Uint8Array,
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
    receivedAt ??= db
      .query<{ received_at: number }, [number]>('SELECT received_at FROM requests WHERE id=?')
      .get(id)!.received_at;
    const digest =
      message.side === 'output'
        ? null
        : hash(
            JSON.stringify(
              message.responsesTextParts?.map(({ kind, text }) => [kind, text]) ?? [
                'non-text',
                message.itemHash,
              ],
            ),
          );
    insert.run(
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
  refreshProofs(db, scopes, restore, { id, normalized });
}

export function removeReplyReplay(db: Database, id: number, restore: (id: number) => Uint8Array) {
  const affected = db
    .query<{ scope: string }, [number]>(
      'DELETE FROM reply_replay_observations WHERE request_id=? RETURNING scope',
    )
    .all(id);
  refreshProofs(db, new Set(affected.map(({ scope }) => scope)), restore);
}

const laterWitnesses = `FROM reply_replay_observations w
  JOIN reply_replay_observations o ON o.scope=w.scope
  WHERE w.side='input' AND o.side='output' AND o.request_id=? AND o.message_index=? AND ${follows}`;

function refreshProofs(
  db: Database,
  scopes: Set<string>,
  restore: (id: number) => Uint8Array,
  incoming?: { id: number; normalized: NormalizedRequest },
) {
  let restored: { id: number; normalized: NormalizedRequest } | undefined;
  function archived(row: Observation) {
    if (incoming?.id === row.request_id) return incoming.normalized[row.side][row.message_index];
    if (restored?.id !== row.request_id) {
      const envelope = JSON.parse(
        new TextDecoder('utf-8', { fatal: true }).decode(restore(row.request_id)),
      ) as Envelope;
      restored = { id: row.request_id, normalized: normalizeEnvelope(envelope) };
    }
    return restored.normalized[row.side][row.message_index];
  }
  for (const scope of scopes) {
    const origins = db
      .query<Observation, [string]>(
        "SELECT * FROM reply_replay_observations WHERE scope=? AND side='output' LIMIT 2",
      )
      .all(scope);
    const origin = origins[0];
    if (origins.length !== 1 || !origin?.replayable) continue;
    const { request_id: id, message_index: index } = origin;
    const witness = db
      .query<Observation, [number, number]>(`SELECT w.* ${laterWitnesses} LIMIT 1`)
      .get(id, index);
    if (
      !witness?.digest ||
      db
        .query(
          `SELECT 1 FROM reply_replay_proofs WHERE request_id=? AND message_index=? AND digest=?`,
        )
        .get(id, index, witness.digest) ||
      db.query(`SELECT 1 ${laterWitnesses} AND w.digest!=? LIMIT 1`).get(id, index, witness.digest)
    )
      continue;
    const original = archived(origin);
    const later = archived(witness);
    if (original && later && confirms(original, later))
      db.query(`INSERT INTO reply_replay_proofs(request_id,message_index,digest,preview_json)
        VALUES(?,?,?,?)`).run(id, index, witness.digest, JSON.stringify(interactionPreview(later)));
  }
}

interface ReplyReplaySource {
  request_id: number;
  message_index: number;
  digest: string;
  preview_json: string;
  host_request_id: string;
}

export function replyReplaySource(
  db: Database,
  id: number,
  index: number,
): ReplyReplaySource | null {
  return db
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
