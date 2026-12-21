import type { Envelope } from '../contracts';
import { hash } from './codec';
import type { Database } from './database';
import { normalizeEnvelope } from './normalize';
import type { NormalizedMessage, NormalizedRequest } from './normalize/types';

interface ProcessRequest {
  id: number;
  parent_id: number | null;
  parent_coverage: number;
}

export async function requestHistoryBoundary(
  db: Database,
  normalized: NormalizedRequest,
  row: ProcessRequest,
) {
  if (normalized.previousResponseId) return 0;
  const coverage = row.parent_coverage;
  let boundary = normalized.leadingHistoryCount;
  if (row.parent_id !== null) {
    // A shorter proven parent prefix may stop partway through an older exchange. Its
    // explicitly completed final answer, replayed immediately before this prompt run,
    // closes the historical prefix. Uncertain input stays available as current evidence.
    const prompt = await db
      .query<{ message_index: number }, [number, number]>(
        "SELECT message_index FROM interaction_messages WHERE request_id=? AND side='input' AND kind='prompt' AND message_index>=? ORDER BY message_index LIMIT 1",
      )
      .get(row.id, coverage);
    if (!prompt) return coverage;
    boundary = prompt.message_index;
  }
  if (normalized.input[boundary]?.kind === 'user' || normalized.input[boundary]?.kind === 'media') {
    while (boundary > coverage) {
      const prev = normalized.input[boundary - 1]!;
      if (
        prev.kind !== 'system' &&
        prev.kind !== 'context' &&
        prev.kind !== 'user' &&
        !(prev.kind === 'media' && prev.role === 'user')
      )
        break;
      boundary--;
    }
  }
  if (row.parent_id === null) return boundary;
  const previous = normalized.input[boundary - 1];
  return previous?.kind === 'assistant' &&
    previous.responsePhase === 'final_answer' &&
    previous.declaredComplete
    ? boundary
    : coverage;
}

export async function processInputs(
  db: Database,
  normalized: NormalizedRequest,
  row: ProcessRequest,
) {
  return normalized.input
    .slice(await requestHistoryBoundary(db, normalized, row))
    .filter(
      (message) => message.interrupted || (message.kind !== 'system' && message.kind !== 'context'),
    );
}

export function replayKey(message: NormalizedMessage) {
  return !message.interrupted &&
    message.kind === 'user' &&
    message.itemIdHash &&
    message.wireItemType === 'message'
    ? hash(message.itemIdHash + message.itemHash)
    : undefined;
}

export type ProcessInput = [index: number, replayKey?: string];

export async function indexProcess(
  db: Database,
  row: ProcessRequest,
  normalized: NormalizedRequest,
) {
  const inputs: ProcessInput[] = [];
  let always = false;
  for (const message of await processInputs(db, normalized, row)) {
    if (message.kind !== 'user' && message.kind !== 'media') {
      always = true;
      break;
    }
    const key = replayKey(message);
    inputs.push(key ? [message.index, key] : [message.index]);
  }
  await db
    .query(
      'INSERT INTO interaction_process VALUES(?,?,?) ON CONFLICT(request_id) DO UPDATE SET output_count=excluded.output_count, inputs=excluded.inputs',
    )
    .run(row.id, normalized.output.length, always ? null : JSON.stringify(inputs));
}

export async function backfillProcess(db: Database, restore: (id: number) => Promise<Uint8Array>) {
  const missing = `FROM interaction_steps s JOIN requests r ON r.id=s.request_id
    LEFT JOIN interaction_process p ON p.request_id=s.request_id WHERE p.request_id IS NULL`;
  if (!(await db.query(`SELECT 1 ${missing} LIMIT 1`).get())) return;
  await db.transaction(async () => {
    // A captured output without a timeline index always appears in the process. The
    // complete evidence prefix alone proves this for most historical tool requests.
    await db.exec(`INSERT INTO interaction_process
      SELECT r.id, r.evidence_count-r.input_count, NULL ${missing}
      AND r.evidence_count-r.input_count > (SELECT count(*) FROM interaction_messages m
        WHERE m.request_id=r.id AND m.side='output')`);
    for (const row of await db
      .query<ProcessRequest, []>(`SELECT r.id,r.parent_id,r.parent_coverage ${missing}`)
      .all()) {
      const envelope: Envelope = JSON.parse(new TextDecoder().decode(await restore(row.id)));
      await indexProcess(db, row, normalizeEnvelope(envelope));
    }
  });
}
