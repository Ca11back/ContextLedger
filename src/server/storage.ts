import { Database } from 'bun:sqlite';
import { mkdirSync, statSync } from 'node:fs';
import { dirname } from 'node:path';
import { isEntryCategory } from '../../plugins/ca11back_contextledger/plugin.js';
import { type Envelope, metadata, object, type RecordMeta } from '../contracts';
import { backupOpenDatabase, prepareDatabase, readDatabaseVersion } from './backup';
import { decodeParts, hash, type Prepared, prepare, verify } from './codec';
import type { Config } from './config';
import { LedgerError } from './errors';
import { installGatewayAudit, pruneGatewayAudit } from './gateway-audit-storage';
import {
  assertInteractions,
  InteractionIndex,
  installInteractionSchema,
  interactionProjectionCost,
} from './interaction-index';
import {
  backfillConversations,
  ConversationIndex,
  installConversationSchema,
  SCHEMA_VERSION,
} from './linking';
import { normalizeEnvelope } from './normalize';
import { codexProfile } from './normalize/codex';
import { assertReadingMembership } from './reading-integrity';
import { deleteRequestRoot } from './root-deletion';
import { projectSearch, searchToolEvidence } from './search-evidence';
import { indexThinking, installThinkingIndex, thinkingJson } from './thinking-index';

interface Root extends RecordMeta {
  payload: Uint8Array;
}
interface ObjectRow {
  hash: string;
  length: number;
  codec: string;
  compressed: Uint8Array;
  refcount: number;
}
export function restoreRecord(db: Database, id: number, checkDerivedRefcounts = true): Uint8Array {
  const root = db.query<Root, [number]>('SELECT * FROM requests WHERE id=?').get(id);
  if (!root) throw new LedgerError(404, 'record_not_found');
  try {
    const bytes =
      root.storage_mode === 'whole_zstd'
        ? Bun.zstdDecompressSync(root.payload)
        : Buffer.concat(
            decodeParts(root.payload).map((part) => {
              if ('literal' in part) return Buffer.from(part.literal);
              const item = db
                .query<ObjectRow, [string]>('SELECT * FROM objects WHERE hash=?')
                .get(part.hash);
              if (!item || (checkDerivedRefcounts && item.refcount < 1))
                throw new LedgerError(500, 'missing_object');
              const restored = Bun.zstdDecompressSync(item.compressed);
              verify(restored, part.hash, item.length);
              return restored;
            }),
          );
    verify(bytes, root.body_hash, root.body_length);
    return bytes;
  } catch (error) {
    if (error instanceof LedgerError) throw error;
    throw new LedgerError(500, 'stored_content_integrity_error');
  }
}
interface StorageSpace {
  allocated: number;
  db: number;
  wal: number;
  shm: number;
  live: number;
  reusable: number;
}
export interface StorageSummary {
  allocated: number;
  records: number;
  max: number;
  pressure: string | null;
}
export interface Metrics extends StorageSpace, StorageSummary {
  logical: number;
  objects: number;
}
const autoCheckpointPages = 128;
export class Ledger {
  readonly db: Database;
  readonly conversations: ConversationIndex;
  private readonly interactions: InteractionIndex;
  private readonly pageSize: number;
  private readonly hasGatewayAudit: boolean;
  private maintenanceRunning = false;
  private owner = crypto.randomUUID();
  private pressure: string | null = null;
  private pending = 0;
  private queue: Promise<unknown> = Promise.resolve();
  constructor(readonly config: Config) {
    const version = prepareDatabase(config.database, SCHEMA_VERSION);
    if (version === 0 && config.database !== ':memory:')
      mkdirSync(dirname(config.database), { recursive: true, mode: 0o700 });
    this.db = new Database(config.database, { create: true, strict: true });
    try {
      if (readDatabaseVersion(this.db) !== version) throw new Error('Database version changed');
      if (version === 0) this.db.exec('PRAGMA auto_vacuum=INCREMENTAL');
      const vacuum = this.db.query<{ auto_vacuum: number }, []>('PRAGMA auto_vacuum').get();
      if (vacuum?.auto_vacuum !== 2)
        throw new Error('Database requires auto_vacuum=INCREMENTAL; migrate offline');
      this.db.exec(
        `PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=2000; PRAGMA wal_autocheckpoint=${autoCheckpointPages}; PRAGMA journal_size_limit=1048576`,
      );
      const journal = this.db.query<{ journal_mode: string }, []>('PRAGMA journal_mode').get();
      if (config.database !== ':memory:' && journal?.journal_mode !== 'wal')
        throw new Error('Database requires WAL mode');
      if (version === 0)
        this.transaction(() => {
          this.db.exec(`CREATE TABLE IF NOT EXISTS requests (
      id INTEGER PRIMARY KEY AUTOINCREMENT, received_at INTEGER NOT NULL, source TEXT NOT NULL, upload_id TEXT NOT NULL,
      host_request_id TEXT NOT NULL, model TEXT NOT NULL, channel TEXT NOT NULL, user_label TEXT NOT NULL, token_label TEXT NOT NULL,
      outcome TEXT NOT NULL, truncated INTEGER NOT NULL, media INTEGER NOT NULL, duration_ms REAL,
      body_hash TEXT NOT NULL, body_length INTEGER NOT NULL, wire_manifest_hash TEXT,
      storage_mode TEXT NOT NULL CHECK(storage_mode IN ('item_cas','whole_zstd')), payload BLOB NOT NULL,
      UNIQUE(source, upload_id));
      CREATE INDEX IF NOT EXISTS requests_time ON requests(received_at,id);
      CREATE INDEX IF NOT EXISTS requests_host ON requests(host_request_id,id);
      CREATE INDEX IF NOT EXISTS requests_model ON requests(model,id);
      CREATE INDEX IF NOT EXISTS requests_channel ON requests(channel,id);
      CREATE INDEX IF NOT EXISTS requests_user ON requests(user_label,id);
      CREATE INDEX IF NOT EXISTS requests_token ON requests(token_label,id);
      CREATE INDEX IF NOT EXISTS requests_flags ON requests(outcome,truncated,media,id);
      CREATE TABLE IF NOT EXISTS objects(hash TEXT PRIMARY KEY, length INTEGER NOT NULL, codec TEXT NOT NULL DEFAULT 'zstd-v1', compressed BLOB NOT NULL, refcount INTEGER NOT NULL CHECK(refcount>=0));
      CREATE TABLE IF NOT EXISTS maintenance_lease(id INTEGER PRIMARY KEY CHECK(id=1), owner TEXT NOT NULL, epoch INTEGER NOT NULL, expires INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS uploads(upload_id TEXT PRIMARY KEY, source TEXT NOT NULL, manifest_hash TEXT NOT NULL, manifest TEXT,
        envelope_hash TEXT NOT NULL, envelope_bytes INTEGER NOT NULL, state TEXT NOT NULL, reason TEXT NOT NULL DEFAULT 'awaiting_objects',
        created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, completed_at INTEGER, record_id INTEGER, completed_by_upload_id TEXT, hint TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS uploads_state_time ON uploads(state,created_at);
      CREATE TABLE IF NOT EXISTS pending_pins(upload_id TEXT NOT NULL REFERENCES uploads(upload_id) ON DELETE CASCADE, hash TEXT NOT NULL, length INTEGER NOT NULL, idx INTEGER NOT NULL, priority INTEGER NOT NULL, PRIMARY KEY(upload_id,hash));
      CREATE INDEX IF NOT EXISTS pending_pins_hash ON pending_pins(hash);
      `);
          installConversationSchema(this.db);
          installInteractionSchema(this.db);
          this.db.exec(`PRAGMA user_version=${SCHEMA_VERSION}`);
        });
      this.db.exec(
        "CREATE INDEX IF NOT EXISTS requests_memory ON requests(conversation_id) WHERE request_kind='memory'",
      );
      installThinkingIndex(this.db);
      if (config.gateway) installGatewayAudit(this.db);
      this.hasGatewayAudit = Boolean(
        this.db
          .query("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='gateway_audit_state'")
          .get(),
      );
      this.conversations = new ConversationIndex(this.db);
      this.interactions = new InteractionIndex(this.db, (id) => this.restore(id));
      this.pageSize = this.db.query<{ page_size: number }, []>('PRAGMA page_size').get()!.page_size;
    } catch (error) {
      this.db.close();
      throw error;
    }
  }
  private transaction<T>(fn: () => T): T {
    return this.db.transaction(fn).immediate();
  }
  private storageSpace(): StorageSpace {
    const pages = this.db.query<{ page_count: number }, []>('PRAGMA page_count').get()!.page_count;
    const free = this.db
      .query<{ freelist_count: number }, []>('PRAGMA freelist_count')
      .get()!.freelist_count;
    const size = (suffix: string) => {
      try {
        return statSync(this.config.database + suffix).size;
      } catch {
        return 0;
      }
    };
    const db = this.config.database === ':memory:' ? pages * this.pageSize : size(''),
      wal = size('-wal'),
      shm = size('-shm');
    return {
      allocated: db + wal + shm,
      db,
      wal,
      shm,
      live: (pages - free) * this.pageSize,
      reusable: free * this.pageSize,
    };
  }
  private storageCounters() {
    return {
      records: this.db.query<{ count: number }, []>('SELECT count(*) AS count FROM requests').get()!
        .count,
      max: this.config.maxStorageBytes,
      pressure: this.pressure,
    };
  }
  storageSummary(): StorageSummary {
    return { allocated: this.storageSpace().allocated, ...this.storageCounters() };
  }
  metrics(): Metrics {
    const scalar = (sql: string) =>
      Number(Object.values(this.db.query(sql).get() as Record<string, number>)[0]);
    return {
      ...this.storageSpace(),
      logical:
        scalar(
          "SELECT coalesce(sum(length(payload)+length(CAST(coalesce(response_id,'') AS BLOB))+length(CAST(coalesce(user_id,'') AS BLOB))+length(CAST(coalesce(token_id,'') AS BLOB))+length(CAST(protocol AS BLOB))+length(CAST(last_user_text AS BLOB))+length(CAST(announced_output AS BLOB))+length(CAST(coalesce(previous_response_id,'') AS BLOB))+2048),0) FROM requests",
        ) +
        scalar('SELECT coalesce(sum(length(compressed)+128),0) FROM objects') +
        scalar(
          "SELECT coalesce(sum(length(CAST(title AS BLOB))+length(CAST(models AS BLOB))+length(CAST(coalesce(user_id,'') AS BLOB))+length(CAST(coalesce(token_id,'') AS BLOB))+length(CAST(protocol AS BLOB))+1024),0) FROM conversations",
        ) +
        scalar(
          'SELECT coalesce(sum(length(CAST(user_id AS BLOB))+length(CAST(token_id AS BLOB))+length(CAST(protocol AS BLOB))+1024),0) FROM threads',
        ) +
        scalar('SELECT coalesce(sum(length(model)+128),0) FROM conversation_models') +
        scalar('SELECT coalesce(sum(length(CAST(search_summary AS BLOB))),0) FROM requests') +
        scalar('SELECT coalesce(sum(length(CAST(call_id AS BLOB))+512),0) FROM tool_call_origins') +
        scalar(
          'SELECT coalesce(sum(length(CAST(call_id AS BLOB))+768),0) FROM tool_output_candidates',
        ) +
        scalar('SELECT coalesce(sum(length(CAST(call_id AS BLOB))+512),0) FROM tool_output_parts') +
        scalar('SELECT coalesce(sum(length(CAST(call_id AS BLOB))+256),0) FROM search_links') +
        scalar('SELECT coalesce(sum(length(group_key)+256),0) FROM interaction_groups') +
        scalar('SELECT count(*)*256 FROM interaction_steps') +
        scalar(
          'SELECT coalesce(sum(coalesce(length(signature),0)+192),0) FROM body_search_candidates',
        ) +
        scalar('SELECT coalesce(sum(96+coalesce(length(inputs),0)),0) FROM interaction_process') +
        scalar('SELECT count(*)*256 FROM interaction_input_context') +
        scalar('SELECT count(*)*768 FROM reply_replay_observations') +
        scalar(
          'SELECT coalesce(sum(length(CAST(preview_json AS BLOB))+256),0) FROM reply_replay_proofs',
        ) +
        scalar(
          'SELECT coalesce(sum(length(CAST(preview_json AS BLOB))+256),0) FROM interaction_messages',
        ),
      ...this.storageCounters(),
      objects: scalar('SELECT count(*) FROM objects'),
    };
  }
  checkAdmission(cost: number) {
    const space = this.storageSpace();
    // Reusable pages can fund DB growth; WAL still needs separately reserved physical space.
    const projected =
      space.allocated + Math.max(0, cost - space.reusable) + cost * 2 + this.config.reserveBytes;
    if (this.pressure || projected > this.config.maxStorageBytes)
      throw new LedgerError(507, 'storage_pressure');
  }
  async prepareAdmission(cost: number, now = Date.now()) {
    if (this.maintenanceRunning) return;
    const incoming = cost * 3;
    const space = this.storageSpace();
    const cutoff = this.expirationCutoff(now);
    if (
      this.pressure ||
      space.allocated + incoming + this.config.reserveBytes > this.config.maxStorageBytes * 0.9 ||
      (cutoff !== null &&
        this.db.query('SELECT 1 FROM requests WHERE received_at<? LIMIT 1').get(cutoff))
    ) {
      await this.maintain(incoming, now);
    } else if (
      space.wal >= Math.min(autoCheckpointPages * this.pageSize, this.config.reserveBytes) &&
      !this.checkpoint()
    ) {
      this.pressure = 'wal_checkpoint_blocked';
    }
  }
  async ingest(bytes: Uint8Array, options: InsertOptions = {}) {
    if (this.pending >= 4) throw new LedgerError(503, 'ingestion_busy');
    this.pending++;
    // Bound preparation memory and serialize admission; SQLite commit is synchronous.
    const operation = this.queue.then(() => this.insert(bytes, options));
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
    const duplicate = this.db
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
    // Conservative B-tree/WAL expansion reserve; reject an inadmissible single record before deleting history.
    const baseCost =
      prepared.payload.length +
      (thinking ? Buffer.byteLength(thinking) * 3 + 256 : 0) +
      Buffer.byteLength(JSON.stringify(searchProjection)) * 3 +
      searchEvidence.origins.reduce(
        (sum, origin) => sum + Buffer.byteLength(origin.callId) + 768,
        0,
      ) +
      searchEvidence.parts.reduce(
        (sum, part) => sum + 3 * Buffer.byteLength(part.callId) + 2048,
        0,
      ) +
      (normalized.requestKind === 'prewarm' ? 0 : interactionProjectionCost(normalized)) +
      16_384 +
      Buffer.byteLength(normalized.responseId ?? '') +
      Buffer.byteLength(normalized.previousResponseId ?? '') +
      Buffer.byteLength(JSON.stringify(normalized.announcedOutput)) +
      3 *
        (Buffer.byteLength(normalized.userId ?? '') +
          Buffer.byteLength(normalized.tokenId ?? '') +
          Buffer.byteLength(normalized.protocol)) +
      Buffer.byteLength(meta.model);
    const cost =
      baseCost +
      [...prepared.objects.values()].reduce(
        (n, o) =>
          n +
          (this.db.query('SELECT 1 FROM objects WHERE hash=?').get(o.hash)
            ? 0
            : o.compressed.length + 256),
        0,
      );
    if (cost * 3 + this.config.reserveBytes > this.config.maxStorageBytes * 0.8)
      throw new LedgerError(507, 'record_exceeds_storage_budget');
    await this.prepareAdmission(cost);
    // Check shared bytes before taking the write lock. This synchronous snapshot
    // is revalidated in the commit; complete prepared bytes cover GC removals.
    const verified = new Map<string, ObjectRow>();
    for (const item of prepared.objects.values()) {
      const current = this.db
        .query<ObjectRow, [string]>('SELECT * FROM objects WHERE hash=?')
        .get(item.hash);
      if (current) {
        if (
          current.length !== item.length ||
          current.codec !== 'zstd-v1' ||
          (current.refcount < 1 &&
            !this.db.query('SELECT 1 FROM pending_pins WHERE hash=?').get(item.hash))
        )
          throw new LedgerError(500, 'object_integrity_error');
        try {
          verify(Bun.zstdDecompressSync(current.compressed), item.hash, item.length);
        } catch {
          throw new LedgerError(500, 'object_integrity_error');
        }
        verified.set(item.hash, current);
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
    const conversationPrepared = this.conversations.prepare(normalized, indexMeta);
    const result = this.transaction(() => {
      const committedAt = options.now?.() ?? Date.now();
      const existing = this.db
        .query<Root, [string, string]>('SELECT * FROM requests WHERE source=? AND upload_id=?')
        .get(envelope.source, envelope.upload_id);
      if (existing) {
        if (existing.body_hash !== bodyHash) throw new LedgerError(409, 'upload_id_conflict');
        return { id: existing.id, duplicate: true, hash: bodyHash };
      }
      const currentObjects = new Map<string, ObjectRow>();
      let commitCost = baseCost;
      for (const item of prepared.objects.values()) {
        const current = this.db
          .query<ObjectRow, [string]>('SELECT * FROM objects WHERE hash=?')
          .get(item.hash);
        if (current) {
          const checked = verified.get(item.hash);
          if (
            !checked ||
            current.length !== checked.length ||
            current.codec !== checked.codec ||
            !Buffer.from(current.compressed).equals(checked.compressed)
          )
            throw new LedgerError(503, 'object_changed_during_preparation');
          if (
            current.refcount < 1 &&
            !this.db.query('SELECT 1 FROM pending_pins WHERE hash=?').get(item.hash)
          )
            throw new LedgerError(500, 'object_integrity_error');
          currentObjects.set(item.hash, current);
        } else commitCost += item.compressed.length + 256;
      }
      this.checkAdmission(commitCost);
      for (const item of prepared.objects.values()) {
        // Prepared objects are complete regardless of concurrent GC; never depend on earlier presence checks.
        const current = currentObjects.get(item.hash);
        if (current)
          this.db.query('UPDATE objects SET refcount=refcount+1 WHERE hash=?').run(item.hash);
        else
          this.db
            .query('INSERT INTO objects(hash,length,compressed,refcount) VALUES(?,?,?,1)')
            .run(item.hash, item.length, item.compressed);
      }
      const result = this.db
        .query(
          `INSERT INTO requests(received_at,source,upload_id,host_request_id,model,channel,user_label,token_label,outcome,truncated,media,duration_ms,body_hash,body_length,storage_mode,payload,wire_manifest_hash) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        )
        .run(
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
          prepared.payload,
          options.manifestHash ?? null,
        );
      const id = Number(result.lastInsertRowid);
      indexThinking(this.db, id, thinking);
      const membership = this.conversations.insert(
        id,
        { ...indexMeta, received_at: options.receivedAt ?? committedAt },
        conversationPrepared,
      );
      if (membership) this.interactions.insert(membership, normalized);
      if (options.finalizeUpload) {
        const changed = this.db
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
        this.db.query('DELETE FROM pending_pins WHERE upload_id=?').run(options.finalizeUpload);
      }
      return { id, duplicate: false, hash: bodyHash };
    });
    // SQLite can rewrite shared object overflow pages when changing refcounts.
    // Reclaim their WAL frames if the commit exceeded the allocation estimate.
    if (this.storageSpace().allocated > this.config.maxStorageBytes && !this.checkpoint())
      this.pressure = 'wal_checkpoint_blocked';
    return result;
  }
  restore(id: number, checkDerivedRefcounts = true): Uint8Array {
    return restoreRecord(this.db, id, checkDerivedRefcounts);
  }
  detail(id: number) {
    const meta = this.db
      .query<RecordMeta, [number]>(`SELECT ${metaColumns} FROM requests WHERE id=?`)
      .get(id);
    if (!meta) throw new LedgerError(404, 'record_not_found');
    return { meta, received_json: new TextDecoder().decode(this.restore(id)) };
  }
  list(params: URLSearchParams) {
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
    const rows = this.db
      .query<RecordMeta, (string | number)[]>(
        `SELECT ${metaColumns} FROM requests ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY id DESC LIMIT ?`,
      )
      .all(...args, limit + 1);
    const more = rows.length > limit;
    if (more) rows.pop();
    return { rows, cursor: more ? rows.at(-1)!.id : null };
  }
  private deleteRoot(id: number, retention?: { reason: 'age' | 'space'; now: number }) {
    deleteRequestRoot(
      this.db,
      id,
      (requestId) => {
        this.interactions.remove(requestId);
        this.conversations.remove(requestId);
      },
      this.config.gateway ? retention : undefined,
    );
  }
  private checkpoint(): boolean {
    // A reader can prevent WAL reset even after all frames were copied. Inspect
    // SQLite's result instead of inferring progress from a byte threshold, and
    // never block the application event loop waiting for that reader.
    this.db.exec('PRAGMA busy_timeout=0');
    try {
      return (
        this.db.query<{ busy: number }, []>('PRAGMA wal_checkpoint(TRUNCATE)').get()?.busy === 0
      );
    } finally {
      this.db.exec('PRAGMA busy_timeout=2000');
    }
  }
  private expirationCutoff(now: number) {
    return this.config.maxAgeDays ? now - this.config.maxAgeDays * 86_400_000 : null;
  }
  async maintain(incoming = 0, now = Date.now()) {
    if (this.maintenanceRunning) return;
    this.maintenanceRunning = true;
    let epoch = 0;
    try {
      const lease = this.transaction(() => {
        this.db
          .query(
            `INSERT INTO maintenance_lease VALUES(1,?,1,?) ON CONFLICT(id) DO UPDATE SET owner=excluded.owner,epoch=maintenance_lease.epoch+1,expires=excluded.expires WHERE maintenance_lease.expires<? OR maintenance_lease.owner=?`,
          )
          .run(this.owner, now + 10_000, now, this.owner);
        return this.db
          .query<{ owner: string; epoch: number }, []>(
            'SELECT owner,epoch FROM maintenance_lease WHERE id=1',
          )
          .get();
      });
      if (lease?.owner !== this.owner) return;
      epoch = lease.epoch;
      this.pressure = null;
      if (!this.checkpoint()) {
        this.pressure = 'wal_checkpoint_blocked';
        return;
      }
      const auditPruned =
        this.hasGatewayAudit && this.transaction(() => pruneGatewayAudit(this.db, now));
      let previous = this.storageSpace();
      if (previous.reusable || auditPruned) {
        this.db.exec('PRAGMA incremental_vacuum(64)');
        if (!this.checkpoint()) {
          this.pressure = 'wal_checkpoint_blocked';
          return;
        }
        previous = this.storageSpace();
      }
      // A pinned WAL must not cause root deletion in pursuit of unavailable reclamation.
      if (previous.wal > this.config.reserveBytes) {
        this.pressure = 'wal_checkpoint_blocked';
        return;
      }
      const triggered =
        previous.allocated + incoming + this.config.reserveBytes >
        this.config.maxStorageBytes * 0.9;
      const cutoff = this.expirationCutoff(now);
      let stalled = 0;
      for (let batch = 0; batch < 8; batch++) {
        const pressure =
          triggered &&
          previous.allocated + incoming + this.config.reserveBytes >
            this.config.maxStorageBytes * 0.8;
        const ids = this.db
          .query<{ id: number }, (number | null)[]>(
            `SELECT id FROM requests ${pressure ? '' : 'WHERE received_at<?'} ORDER BY received_at,id LIMIT 8`,
          )
          .all(...(pressure ? [] : [cutoff ?? -1]));
        if (!ids.length) {
          this.transaction(() => this.conversations.cleanupThreads());
          break;
        }
        this.transaction(() => {
          const leaseCheck = this.db
            .query(
              'UPDATE maintenance_lease SET expires=? WHERE id=1 AND owner=? AND epoch=? AND expires>=?',
            )
            .run(Date.now() + 10_000, this.owner, epoch, Date.now());
          if (leaseCheck.changes !== 1) throw new LedgerError(503, 'maintenance_lease_lost');
          for (const item of ids)
            this.deleteRoot(item.id, { reason: pressure ? 'space' : 'age', now });
          this.conversations.cleanupThreads();
        });
        this.db.exec('PRAGMA incremental_vacuum(64)');
        if (!this.checkpoint()) {
          this.pressure = 'wal_checkpoint_blocked';
          break;
        }
        const after = this.storageSpace();
        if (after.wal > this.config.reserveBytes) {
          this.pressure = 'wal_checkpoint_blocked';
          break;
        }
        // Logical metadata always shrinks when a root disappears; that does not
        // prove a single storage page became reclaimable or reusable.
        const progress = Math.max(
          previous.allocated - after.allocated,
          previous.live - after.live,
          after.reusable - previous.reusable,
        );
        if (progress < this.pageSize) stalled++;
        else stalled = 0;
        if (stalled >= 3) {
          this.pressure = 'maintenance_no_progress';
          break;
        }
        await Bun.sleep(0);
        previous = this.storageSpace();
      }
      const final = this.storageSpace();
      if (final.allocated + incoming + this.config.reserveBytes > this.config.maxStorageBytes)
        this.pressure ??= 'maintenance_work_limit';
    } finally {
      if (epoch)
        this.db
          .query('UPDATE maintenance_lease SET expires=0 WHERE id=1 AND owner=? AND epoch=?')
          .run(this.owner, epoch);
      this.maintenanceRunning = false;
    }
  }
  integrity(rebuild = false) {
    const check = () => {
      const expected = new Map<string, number>();
      let checked = 0;
      for (const root of this.db.query<Root, []>('SELECT * FROM requests').iterate()) {
        checked++;
        this.restore(root.id, false);
        if (root.storage_mode === 'item_cas')
          for (const ref of new Set(
            decodeParts(root.payload).flatMap((p) => ('hash' in p ? [p.hash] : [])),
          ))
            expected.set(ref, (expected.get(ref) ?? 0) + 1);
      }
      const errors: string[] = [];
      for (const item of this.db.query<ObjectRow, []>('SELECT * FROM objects').iterate()) {
        verify(Bun.zstdDecompressSync(item.compressed), item.hash, item.length);
        const count = expected.get(item.hash) ?? 0;
        if (item.refcount !== count) {
          errors.push(item.hash);
          if (rebuild)
            this.db.query('UPDATE objects SET refcount=? WHERE hash=?').run(count, item.hash);
        }
      }
      assertInteractions(this.db);
      assertReadingMembership(this.db);
      return { checked, mismatches: errors.length, rebuilt: rebuild };
    };
    return rebuild ? this.transaction(check) : this.db.transaction(check).deferred();
  }
  backfillBackground() {
    return this.transaction(() => {
      const candidates = this.db.query<{ id: number }, []>(
        "SELECT id FROM requests WHERE protocol='openai_responses' AND request_kind='turn'",
      );
      const matches: number[] = [];
      for (const { id } of candidates.iterate()) {
        const envelope: Envelope = JSON.parse(new TextDecoder().decode(this.restore(id)));
        const body = object(object(envelope.report.request).body);
        if (codexProfile(envelope, 'openai_responses', body)?.requestKind === 'memory')
          matches.push(id);
      }
      const update = this.db.query("UPDATE requests SET request_kind='memory' WHERE id=?");
      for (const id of matches) update.run(id);
      return matches.length;
    });
  }
  rebuildThinking() {
    return this.transaction(() => {
      this.db.exec('DELETE FROM request_thinking');
      let checked = 0;
      for (const { id } of this.db.query<{ id: number }, []>('SELECT id FROM requests').iterate()) {
        const envelope: Envelope = JSON.parse(new TextDecoder().decode(this.restore(id)));
        indexThinking(this.db, id, thinkingJson(envelope));
        checked++;
      }
      return checked;
    });
  }
  rebuildConversations() {
    backfillConversations(this.db, (id) => this.restore(id));
  }
  backup(destination: string) {
    backupOpenDatabase(this.db, destination, this.config.database);
  }
  close() {
    this.db.close();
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
