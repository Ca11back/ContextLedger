import { isEntryCategory } from '../../plugins/ca11back_contextledger/plugin.js';
import { type Envelope, metadata, object, type RecordMeta } from '../contracts';
import { rotationStart, rotationTarget } from '../retention';
import { AttachmentArchive } from './attachments';
import { decodeParts, hash, type Prepared, prepare, verify } from './codec';
import type { Config } from './config';
import { Database } from './database';
import { failureDiagnostic } from './diagnostics';
import { LedgerError } from './errors';
import { pruneGatewayAudit } from './gateway-audit-storage';
import { assertInteractions, InteractionIndex } from './interaction-index';
import { ConversationIndex } from './linking';
import { normalizeEnvelope } from './normalize';
import { codexProfile } from './normalize/codex';
import { loadObjects, type StoredObject, writeObjects } from './objects';
import { assertReadingMembership } from './reading-integrity';
import { deleteRequestRoot } from './root-deletion';
import { projectSearch, searchToolEvidence } from './search-evidence';
import { indexThinking, thinkingJson } from './thinking-index';

interface Root extends RecordMeta {
  payload: Uint8Array;
}
export async function restoreRecord(db: Database, id: number, checkDerivedRefcounts = true) {
  return db.snapshot(() => restoreFromSnapshot(db, id, checkDerivedRefcounts));
}
async function restoreFromSnapshot(db: Database, id: number, checkDerivedRefcounts: boolean) {
  const root = await db
    .query<Root>(
      'SELECT r.storage_mode,r.body_hash,r.body_length,p.payload FROM requests r JOIN request_payloads p ON p.request_id=r.id WHERE r.id=?',
    )
    .get(id);
  if (!root) throw new LedgerError(404, 'record_not_found');
  try {
    let bytes: Buffer;
    if (root.storage_mode === 'whole_zstd') bytes = await Bun.zstdDecompress(root.payload);
    else {
      const parts = decodeParts(root.payload);
      const refs = new Set(parts.flatMap((p) => ('hash' in p ? [p.hash] : [])));
      const chunks = await loadObjects(db, refs);
      if (chunks.size !== refs.size) throw new LedgerError(500, 'missing_object');
      const decoded = new Map<string, Buffer>();
      for (const item of chunks.values()) {
        if (checkDerivedRefcounts && item.refcount < 1)
          throw new LedgerError(500, 'missing_object');
        const restored = await Bun.zstdDecompress(item.compressed);
        verify(restored, item.hash, item.length);
        decoded.set(item.hash, restored);
      }
      bytes = Buffer.concat(
        parts.map((p) => ('literal' in p ? Buffer.from(p.literal) : decoded.get(p.hash)!)),
      );
    }
    verify(bytes, root.body_hash, root.body_length);
    return bytes;
  } catch (error) {
    if (
      error instanceof LedgerError ||
      error instanceof Bun.SQL.PostgresError ||
      (error instanceof Error && error.name === 'AbortError')
    )
      throw error;
    throw new LedgerError(500, 'stored_content_integrity_error');
  }
}
export interface StorageSummary {
  allocated: number;
  records: number;
  max: number;
  pressure: string | null;
}
export class Ledger {
  readonly db: Database;
  readonly attachments = new AttachmentArchive(this);
  readonly conversations: ConversationIndex;
  private readonly interactions: InteractionIndex;
  private pending = 0;
  private queue: Promise<unknown> = Promise.resolve();
  private maintenance?: Promise<void>;
  private cleaning = false;
  private sizeSample?: { bytes: number; at: number };
  private sampling?: Promise<number>;
  constructor(
    readonly config: Config,
    db = new Database(config.database),
  ) {
    this.db = db;
    this.conversations = new ConversationIndex(db);
    this.interactions = new InteractionIndex(db, async (id) => await this.restore(id));
  }
  private async transaction<T>(fn: () => Promise<T>) {
    return await this.db.transaction(fn);
  }
  // Shared across dashboard clients, populated only when details are opened.
  private async databaseBytes() {
    if (this.sizeSample && Date.now() - this.sizeSample.at < 600_000) return this.sizeSample.bytes;
    this.sampling ??= this.db
      .query<{ bytes: number }>('SELECT pg_database_size(current_database()) AS bytes')
      .get()
      .then((row) => {
        this.sizeSample = { bytes: row!.bytes, at: Date.now() };
        return row!.bytes;
      })
      .finally(() => {
        this.sampling = undefined;
      });
    return this.sampling;
  }
  async storageDetails() {
    const row = await this.db
      .query<{ oldest: number | null }>('SELECT min(received_at) AS oldest FROM requests')
      .get();
    return {
      oldest: row!.oldest,
      databaseBytes: await this.databaseBytes(),
      maxAgeDays: this.config.maxAgeDays ?? null,
    };
  }
  private pressure(allocated: number) {
    if (this.cleaning) return 'cleaning';
    return allocated >= this.config.maxStorageBytes ? 'storage_pressure' : null;
  }
  async storageSummary(): Promise<StorageSummary> {
    const { allocated, records } = (await this.db
      .query<{ allocated: number; records: number }>('SELECT allocated,records FROM archive_usage')
      .get())!;
    const max = this.config.maxStorageBytes;
    return {
      allocated,
      records,
      max,
      pressure: this.pressure(allocated),
    };
  }
  async metrics() {
    const usage = (await this.db
      .query<{ allocated: number; records: number; objects: number }>(
        'SELECT allocated,records,objects FROM archive_usage',
      )
      .get())!;
    const max = this.config.maxStorageBytes;
    return {
      ...usage,
      logical: usage.allocated,
      max,
      pressure: this.pressure(usage.allocated),
    };
  }
  async checkAdmission(cost: number) {
    if (
      (await this.storageSummary()).allocated + cost + this.config.reserveBytes >
      this.config.maxStorageBytes
    )
      throw new LedgerError(507, 'storage_pressure');
  }
  async ingest(bytes: Uint8Array, options: InsertOptions = {}) {
    if (this.pending >= 4) throw new LedgerError(503, 'ingestion_busy');
    this.pending++;
    // Bound preparation memory and serialize admission across uploads.
    const operation = this.queue.then(() => this.db.write(() => this.insert(bytes, options)));
    this.queue = operation.catch(() => undefined);
    try {
      return await operation;
    } finally {
      this.pending--;
    }
  }
  private async insert(bytes: Uint8Array, options: InsertOptions) {
    if (bytes.length > (options.prepared ? 32 * 1024 * 1024 : this.config.maxBodyBytes))
      throw new LedgerError(413, 'body_too_large');
    let envelope: Envelope;
    try {
      const parsed = object(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)));
      if (
        parsed.version !== 2 ||
        typeof parsed.upload_id !== 'string' ||
        !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
          parsed.upload_id,
        ) ||
        parsed.source !== this.config.source ||
        !parsed.report ||
        Array.isArray(parsed.report) ||
        typeof parsed.report !== 'object' ||
        !parsed.context ||
        Array.isArray(parsed.context) ||
        typeof parsed.context !== 'object'
      )
        throw new Error();
      if (!validEnvelopeWrappers(parsed)) throw new Error();
      envelope = parsed as unknown as Envelope;
    } catch {
      throw new LedgerError(400, 'invalid_envelope');
    }
    const bodyHash = hash(bytes);
    const duplicate = await this.db
      .query<Root, [string, string]>('SELECT * FROM requests WHERE source=? AND upload_id=?')
      .get(envelope.source, envelope.upload_id);
    if (duplicate) {
      if (duplicate.body_hash !== bodyHash) throw new LedgerError(409, 'upload_id_conflict');
      return { id: duplicate.id, duplicate: true, hash: bodyHash };
    }
    const prepared = options.prepared ?? (await prepare(bytes, options.forceWhole));
    const meta = metadata(envelope);
    const thinking = thinkingJson(envelope);
    const normalized = normalizeEnvelope(envelope);
    const searchProjection = projectSearch(envelope, normalized);
    const searchEvidence = searchToolEvidence(envelope, normalized);
    const objects = [...prepared.objects.values()];
    const budget = this.config.maxStorageBytes;
    const minimum = objects.reduce(
      (n, item) => n + item.compressed.length + 128,
      prepared.payload.length,
    );
    if (minimum > budget) throw new LedgerError(507, 'record_exceeds_storage_budget');
    const shared: string[] = [];
    if (!options.finalizeUpload) {
      const existing = await loadObjects(this.db, prepared.objects.keys());
      for (const item of objects) {
        const stored = existing.get(item.hash);
        if (!stored) continue;
        shared.push(item.hash);
        if (stored.codec !== 'zstd-v1' || stored.length !== item.length)
          throw new LedgerError(500, 'object_integrity_error');
        try {
          verify(await Bun.zstdDecompress(stored.compressed), item.hash, item.length);
        } catch {
          throw new LedgerError(500, 'object_integrity_error');
        }
      }
    }
    const indexMeta = {
      ...meta,
      rawUsage: envelope.report.usage,
      rawCost: envelope.report.cost,
      searchProjection,
      searchEvidence,
      source: envelope.source,
      received_at: options.receivedAt ?? options.now?.() ?? Date.now(),
    };
    const attachments = this.attachments.shouldEnqueue(envelope);
    let rotate = false;
    const receipt = await this.transaction(async () => {
      const existing = await this.db
        .query<Root, [string, string]>('SELECT * FROM requests WHERE source=? AND upload_id=?')
        .get(envelope.source, envelope.upload_id);
      if (existing) {
        if (existing.body_hash !== bodyHash) throw new LedgerError(409, 'upload_id_conflict');
        return { id: existing.id, duplicate: true, hash: bodyHash };
      }
      if (options.finalizeUpload) {
        const pinned = await this.db
          .query(`UPDATE objects o SET refcount=o.refcount+1
          FROM pending_pins p WHERE p.upload_id=? AND p.hash=o.hash AND p.length=o.length`)
          .run(options.finalizeUpload);
        if (pinned.changes !== objects.length) throw new LedgerError(500, 'object_integrity_error');
      } else await writeObjects(this.db, objects, false, shared);
      const conversationPrepared = await this.conversations.prepare(normalized, indexMeta);
      const committedAt = options.now?.() ?? Date.now();
      const result = await this.db
        .query<{ id: number }>(
          `INSERT INTO requests(received_at,source,upload_id,host_request_id,model,channel,user_label,token_label,outcome,truncated,media,duration_ms,body_hash,body_length,storage_mode,archive_bytes,wire_manifest_hash) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) RETURNING id`,
        )
        .get(
          options.receivedAt ?? committedAt,
          envelope.source,
          envelope.upload_id,
          meta.host_request_id,
          meta.model,
          meta.channel,
          meta.user_label,
          meta.token_label,
          meta.outcome,
          meta.truncated,
          meta.media,
          meta.duration_ms,
          bodyHash,
          bytes.length,
          prepared.mode,
          0,
          options.manifestHash ?? null,
        );
      const id = result!.id;
      await this.db.query('INSERT INTO request_payloads VALUES(?,?)').run(id, prepared.payload);
      if (attachments) await this.attachments.enqueue(id);
      await indexThinking(this.db, id, thinking);
      const membership = await this.conversations.insert(
        id,
        { ...indexMeta, received_at: options.receivedAt ?? committedAt },
        conversationPrepared,
      );
      if (membership) await this.interactions.insert(membership, normalized);
      const charge = (await this.db
        .query<{ archive_bytes: number }>(`
        UPDATE requests SET archive_bytes=(SELECT bytes FROM archive_request_sizes WHERE request_id=?1)
        WHERE id=?1 RETURNING archive_bytes`)
        .get(id))!;
      const { allocated } = await this.storageSummary();
      rotate = allocated >= (budget * rotationStart) / 100;
      if (allocated > budget) {
        // Rare burst fallback. Charge the indexed record first, protect it from eviction
        // and roll back all removals if this upload cannot commit.
        if (minimum - prepared.payload.length + charge.archive_bytes > budget)
          throw new LedgerError(507, 'record_exceeds_storage_budget');
        while (await this.evictBatch(budget, Date.now(), id)) {
          /* keep the same transaction */
        }
      }
      if (options.finalizeUpload) {
        const changed = await this.db
          .query(
            "UPDATE uploads SET state='complete',reason='verified_assembled',record_id=?,completed_at=?,updated_at=?,completed_by_upload_id=?,manifest=NULL WHERE upload_id=? AND state='partial' AND expires_at>?",
          )
          .run(
            id,
            committedAt,
            committedAt,
            options.completedBy ?? null,
            options.finalizeUpload,
            committedAt,
          );
        if (changed.changes !== 1) throw new LedgerError(410, 'upload_expired');
        await this.db
          .query('DELETE FROM pending_pins WHERE upload_id=?')
          .run(options.finalizeUpload);
      }
      return { id, duplicate: false, hash: bodyHash };
    });
    if (attachments) this.attachments.wake();
    if (rotate) {
      const started = performance.now();
      void this.maintain().catch((error) =>
        failureDiagnostic(error, {
          endpoint: 'storage_maintenance',
          phase: 'maintenance',
          started,
        }),
      );
    }
    return receipt;
  }
  async restore(id: number, checkDerivedRefcounts = true) {
    return await restoreRecord(this.db, id, checkDerivedRefcounts);
  }
  async detail(id: number) {
    const meta = await this.db
      .query<RecordMeta, [number]>(`SELECT ${metaColumns} FROM requests WHERE id=?`)
      .get(id);
    if (!meta) throw new LedgerError(404, 'record_not_found');
    return { meta, received_json: new TextDecoder().decode(await this.restore(id)) };
  }
  async list(params: URLSearchParams) {
    const where: string[] = [],
      args: (string | number)[] = [];
    const allowed: Record<string, string> = {
      request: 'host_request_id',
      model: 'model',
      channel: 'channel',
      user: 'user_label',
      token: 'token_label',
      outcome: 'outcome',
      truncated: 'truncated',
    };
    for (const [key, column] of Object.entries(allowed))
      if (params.get(key)) {
        where.push(`${column}=?`);
        args.push(params.get(key)!);
      }
    for (const [key, comparison] of [
      ['from', '>='],
      ['to', '<='],
      ['cursor', '<'],
    ] as const) {
      const value = params.get(key);
      if (!value) continue;
      if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value)))
        throw new LedgerError(400, 'invalid_filter');
      where.push(`${key === 'cursor' ? 'id' : 'received_at'}${comparison}?`);
      args.push(Number(value));
    }
    const requestedLimit = Number(params.get('limit') ?? 25);
    if (!Number.isSafeInteger(requestedLimit) || requestedLimit < 1)
      throw new LedgerError(400, 'invalid_limit');
    const limit = Math.min(50, requestedLimit);
    const rows = await this.db
      .query<RecordMeta, (string | number)[]>(
        `SELECT ${metaColumns} FROM requests ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY id DESC LIMIT ?`,
      )
      .all(...args, limit + 1);
    const more = rows.length > limit;
    if (more) rows.pop();
    return { rows, cursor: more ? rows.at(-1)!.id : null };
  }
  private async deleteRoot(id: number, retention?: { reason: 'age' | 'space'; now: number }) {
    await deleteRequestRoot(
      this.db,
      id,
      async (requestId) => {
        await this.interactions.remove(requestId);
        await this.conversations.remove(requestId);
      },
      this.config.gateway ? retention : undefined,
    );
  }
  maintain(now = Date.now()) {
    this.maintenance ??= this.runMaintenance(now).finally(() => {
      this.cleaning = false;
      this.maintenance = undefined;
    });
    return this.maintenance;
  }
  private async runMaintenance(now: number) {
    const max = this.config.maxStorageBytes;
    let first = true;
    for (;;) {
      const more = await this.db.transaction(async () => {
        if (first) {
          await pruneGatewayAudit(this.db, now);
          await this.db.query('DELETE FROM attachment_inbox WHERE expires_at<=?').run(now);
        }
        const { allocated } = await this.storageSummary();
        if (allocated >= (max * rotationStart) / 100) this.cleaning = true;
        if (!this.cleaning && !this.config.maxAgeDays) return false;
        return this.evictBatch(this.cleaning ? Math.floor((max * rotationTarget) / 100) : max, now);
      }, 'storage_maintenance');
      if (!more) return;
      first = false;
      // Release the archive lock between batches so ingest can interleave.
      await Bun.sleep(0);
    }
  }
  private async evictBatch(limit: number, now: number, protectedId?: number) {
    const cutoff =
      !protectedId && this.config.maxAgeDays ? now - this.config.maxAgeDays * 86400000 : 0;
    const candidates = await this.db
      .query<{ id: number; received_at: number }>(
        'SELECT id,received_at FROM requests WHERE id<>? ORDER BY received_at,id LIMIT 64',
      )
      .all(protectedId ?? 0);
    let usage = await this.storageSummary();
    let removed = 0;
    for (const row of candidates) {
      const expired = row.received_at < cutoff;
      // A single admissible large request may exceed the low watermark on its own.
      if (!expired && (usage.allocated <= limit || (!protectedId && usage.records <= 1))) break;
      await this.deleteRoot(row.id, { reason: expired ? 'age' : 'space', now });
      removed++;
      usage = await this.storageSummary();
    }
    if (removed) await this.conversations.cleanupThreads();
    if (protectedId && usage.allocated > limit && removed < 64)
      throw new LedgerError(507, 'record_exceeds_storage_budget');
    return removed === 64 && (usage.allocated > limit || cutoff > 0);
  }
  async integrity(rebuild = false) {
    const check = async () => {
      const expected = new Map<string, number>();
      let checked = 0;
      let after = 0;
      for (;;) {
        const root = await this.db
          .query<Root>(
            'SELECT r.id,r.storage_mode,p.payload FROM requests r LEFT JOIN request_payloads p ON p.request_id=r.id WHERE r.id>? ORDER BY r.id LIMIT 1',
          )
          .get(after);
        if (!root) break;
        after = root.id;
        checked++;
        await this.restore(root.id, false);
        if (root.storage_mode === 'item_cas')
          for (const ref of new Set(
            decodeParts(root.payload).flatMap((p) => ('hash' in p ? [p.hash] : [])),
          ))
            expected.set(ref, (expected.get(ref) ?? 0) + 1);
      }
      const errors: string[] = [];
      let last = Buffer.alloc(0);
      for (;;) {
        const batch = await this.db
          .query<StoredObject>(
            "SELECT encode(hash,'hex') hash,compressed,length,refcount FROM objects WHERE hash>? ORDER BY objects.hash LIMIT 64",
          )
          .all(last);
        if (!batch.length) break;
        for (const item of batch) {
          last = Buffer.from(item.hash, 'hex');
          verify(Bun.zstdDecompressSync(item.compressed), item.hash, item.length);
          const count = expected.get(item.hash) ?? 0;
          if (item.refcount !== count) {
            errors.push(item.hash);
            if (rebuild)
              await this.db.query('UPDATE objects SET refcount=? WHERE hash=?').run(count, last);
          }
        }
      }
      await assertInteractions(this.db);
      await assertReadingMembership(this.db);
      return { checked, mismatches: errors.length, rebuilt: rebuild };
    };
    return rebuild
      ? this.db.transaction(check, 'integrity')
      : this.db.snapshot(check, undefined, 'integrity');
  }
  async backfillBackground() {
    return await this.db.transaction(async () => {
      const candidates = this.db.query<{ id: number }, []>(
        "SELECT id FROM requests WHERE protocol='openai_responses' AND request_kind='turn'",
      );
      const matches: number[] = [];
      for (const { id } of await candidates.all()) {
        const envelope: Envelope = JSON.parse(new TextDecoder().decode(await this.restore(id)));
        const body = object(object(envelope.report.request).body);
        if (codexProfile(envelope, 'openai_responses', body)?.requestKind === 'memory')
          matches.push(id);
      }
      const update = this.db.query("UPDATE requests SET request_kind='memory' WHERE id=?");
      for (const id of matches) await update.run(id);
      return matches.length;
    }, 'backfill_background');
  }
  async rebuildThinking() {
    return await this.db.transaction(async () => {
      await this.db.exec('DELETE FROM request_thinking');
      let checked = 0;
      for (const { id } of await this.db
        .query<{ id: number }, []>('SELECT id FROM requests')
        .all()) {
        const envelope: Envelope = JSON.parse(new TextDecoder().decode(await this.restore(id)));
        await indexThinking(this.db, id, thinkingJson(envelope));
        checked++;
      }
      return checked;
    }, 'rebuild_thinking');
  }
  async rebuildConversations() {
    return await this.db.transaction(async () => {
      await this.db.exec(`TRUNCATE interaction_groups,interaction_steps,interaction_input_context,interaction_process,interaction_messages,body_search_candidates,reply_replay_observations,reply_replay_proofs,conversations,conversation_models,threads,search_links,tool_call_origins,tool_output_candidates,tool_output_parts RESTART IDENTITY;
      UPDATE requests SET parent_id=NULL,parent_coverage=0,continuation_eligible=0,link_rule=NULL,
      retry_of=NULL,retry_of_turn=NULL,retry_input_chain=NULL,superseded=0,turn_key=NULL,previous_response_id=NULL,
      conversation_id=NULL,turn_index=NULL,protocol='',thread_key=NULL,session_key=NULL,response_id=NULL,evidence_chain=NULL,input_chain=NULL,search_session_key=NULL,search_output_hash=NULL;`);
      for (const row of await this.db
        .query<{ id: number; source: string; received_at: number; model: string }>(
          'SELECT id,source,received_at,model FROM requests ORDER BY received_at,id',
        )
        .all()) {
        const envelope: Envelope = JSON.parse(new TextDecoder().decode(await this.restore(row.id)));
        const normalized = normalizeEnvelope(envelope);
        const meta = {
          ...row,
          rawUsage: envelope.report.usage,
          rawCost: envelope.report.cost,
          searchProjection: projectSearch(envelope, normalized),
          searchEvidence: searchToolEvidence(envelope, normalized),
        };
        const prepared = await this.conversations.prepare(normalized, meta);
        const membership = await this.conversations.insert(row.id, meta, prepared);
        if (membership) await this.interactions.insert(membership, normalized);
      }
    }, 'rebuild_conversations');
  }
  async close() {
    await this.attachments.close();
    await this.maintenance;
    return await this.db.close();
  }
}
interface InsertOptions {
  forceWhole?: boolean;
  receivedAt?: number;
  prepared?: Prepared;
  manifestHash?: string;
  finalizeUpload?: string;
  completedBy?: string;
  now?: () => number;
}
const envelopeKeys = ['version', 'upload_id', 'source', 'context', 'report', 'capture'];
const captureKeys = [
  'profile',
  'input_capture_bytes',
  'encrypted_content',
  'response',
  'lifecycle_residue',
  'lifecycle_omissions',
  'request_plugins',
  'attachments',
];
const contextKeys = [
  'format',
  'entry',
  'model',
  'upstreamModel',
  'group',
  'channelId',
  'instanceId',
];
const reportKeys = [
  'requestId',
  'user',
  'token',
  'startedAt',
  'durationMs',
  'firstResponseMs',
  'request',
  'response',
  'usage',
  'cost',
  'error',
  'task',
];
const reportWrappers = {
  user: ['id', 'username'],
  token: ['id', 'name'],
  request: ['body', 'media'],
  response: ['status', 'stream', 'body', 'events', 'truncated'],
  usage: [
    'promptTokens',
    'completionTokens',
    'cacheTokens',
    'cacheWriteTokens',
    'cacheCreationTokens',
    'cacheCreationTokens5m',
    'cacheCreationTokens1h',
    'cacheCreationTokens12h',
    'inputTokensTotal',
    'totalTokens',
    'textInput',
    'textOutput',
    'audioInput',
    'audioOutput',
    'audioInputTokenCount',
    'imageOutput',
    'imageCacheTokens',
    'imageCount',
  ],
  cost: ['quota', 'usd'],
  error: ['status', 'code', 'type', 'message'],
  task: ['id', 'status', 'reason', 'finishedAt', 'result'],
};
function validEnvelopeWrappers(envelope: Record<string, unknown>) {
  const allowed = (value: unknown, keys: string[]) =>
    Object.keys(object(value)).every((key) => keys.includes(key));
  const report = object(envelope.report);
  const context = object(envelope.context);
  return (
    allowed(envelope, envelopeKeys) &&
    allowed(context, contextKeys) &&
    (!Object.hasOwn(context, 'entry') || isEntryCategory(context.entry)) &&
    allowed(report, reportKeys) &&
    allowed(envelope.capture, captureKeys) &&
    allowed(object(report.task).result, ['urls', 'texts', 'truncated']) &&
    Object.entries(reportWrappers).every(([key, keys]) => allowed(report[key], keys))
  );
}
const metaColumns =
  'id,received_at,source,upload_id,host_request_id,model,channel,user_label,token_label,outcome,truncated,media,duration_ms,audit_at,report_started_at,body_hash,body_length,storage_mode';
