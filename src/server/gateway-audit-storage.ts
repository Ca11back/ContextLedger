import type { Database } from 'bun:sqlite';
import type {
  GatewayAuditCandidate,
  GatewayAuditReason,
  GatewayAuditResult,
  GatewayLogType,
  GatewayWindow,
} from '../gateway-contracts';
import { type AuditEvent, gatewayId, gatewayRequestId } from './gateway-client';
import type { Ledger } from './storage';

export const auditRetentionMs = 7 * 86_400_000;
const maxCoverage = 512;
const maxDeletions = 512;

export interface AuditGap extends GatewayWindow {
  retryAt: number;
  expiresAt: number;
}

export interface AuditState {
  status: GatewayAuditResult['status'];
  issue?: GatewayAuditResult['issue'];
  checkedAt: number | null;
  runOrigin: GatewayAuditResult['runOrigin'];
  window: GatewayWindow | null;
  gaps: AuditGap[];
  anchor: number | null;
  continuousThrough: number | null;
  expiredGap?: GatewayWindow;
  scheduledTo: number | null;
  scheduledThrough?: number;
  observedConsumptionAt: number | null;
  candidatesClippedUntil: number;
  retryAt?: number;
  failures?: number;
}

const initialState: AuditState = {
  status: 'idle',
  checkedAt: null,
  runOrigin: null,
  window: null,
  gaps: [],
  anchor: null,
  continuousThrough: null,
  scheduledTo: null,
  observedConsumptionAt: null,
  candidatesClippedUntil: 0,
};

interface CoverageRow {
  from_sec: number;
  to_sec: number;
  observed_at: number;
  types: number;
}

function extendScanThrough(windows: GatewayWindow[], through: number) {
  for (const window of windows) {
    if (window.from > through) break;
    through = Math.max(through, window.to);
  }
  return through;
}

interface CandidateRow {
  requestId: string;
  userId: number;
  tokenId: number;
  createdAt: number;
  type: GatewayLogType;
  reason: GatewayAuditReason;
  events: number;
}

const noArchive = `NOT EXISTS (
  SELECT 1 FROM requests r INDEXED BY requests_host
  WHERE r.host_request_id=c.request_id AND r.source=c.source
    AND r.user_id=CAST(NULLIF(c.user_id,0) AS TEXT) AND r.token_id=CAST(NULLIF(c.token_id,0) AS TEXT)
)`;

export function installGatewayAudit(db: Database) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS gateway_audit_state (
      source TEXT PRIMARY KEY, state TEXT NOT NULL
    ) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS gateway_audit_coverage (
      source TEXT NOT NULL, from_sec INTEGER NOT NULL, to_sec INTEGER NOT NULL,
      observed_at INTEGER NOT NULL, types INTEGER NOT NULL, PRIMARY KEY(source,from_sec)
    ) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS gateway_audit_candidates (
      source TEXT NOT NULL, request_id TEXT NOT NULL, user_id INTEGER NOT NULL, token_id INTEGER NOT NULL,
      created_at INTEGER NOT NULL, type INTEGER NOT NULL, reason TEXT NOT NULL,
      events INTEGER NOT NULL, observed_at INTEGER NOT NULL,
      PRIMARY KEY(source,created_at,request_id,user_id,token_id,type,reason)
    ) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS gateway_audit_deletions (
      source TEXT NOT NULL, request_id TEXT NOT NULL, user_id INTEGER NOT NULL, token_id INTEGER NOT NULL,
      removed_at INTEGER NOT NULL, reason TEXT NOT NULL,
      PRIMARY KEY(source,request_id,user_id,token_id)
    ) WITHOUT ROWID;
  `);
}

// Run inside the existing maintenance transaction, after its WAL checkpoint.
// Expiration needs no PAT and is capped even for a backlog after long downtime.
export function pruneGatewayAudit(db: Database, now: number) {
  const cutoff = now - auditRetentionMs;
  let changed = 0;
  for (const [table, timestamp, key] of [
    ['gateway_audit_coverage', 'observed_at', 'source,from_sec'],
    [
      'gateway_audit_candidates',
      'observed_at',
      'source,created_at,request_id,user_id,token_id,type,reason',
    ],
    ['gateway_audit_deletions', 'removed_at', 'source,request_id,user_id,token_id'],
  ]) {
    changed += db
      .query(`
      DELETE FROM ${table} WHERE (${key}) IN (
        SELECT ${key} FROM ${table} WHERE ${timestamp}<=? LIMIT 16
      )
    `)
      .run(cutoff).changes;
  }
  changed += db
    .query(`
    UPDATE gateway_audit_state
    SET state=json_set(state,'$.gaps',(
      SELECT json_group_array(json(g.value)) FROM json_each(state,'$.gaps') g
      WHERE json_extract(g.value,'$.expiresAt')>?1
    ))
    WHERE source IN (
      SELECT a.source FROM gateway_audit_state a
      WHERE EXISTS (
        SELECT 1 FROM json_each(a.state,'$.gaps') g
        WHERE json_extract(g.value,'$.expiresAt')<=?1
      )
      LIMIT 1
    )
  `)
    .run(now).changes;
  return changed !== 0;
}

export interface AuditDeletion {
  source: string;
  host_request_id: string;
  user_id: string | null;
  token_id: string | null;
}

/** Called only after the root was deleted, within its existing transaction. */
export function retainAuditDeletion(
  db: Database,
  row: AuditDeletion,
  mode: 'age' | 'space' | 'purge',
  now: number,
) {
  const requestId = gatewayRequestId(row.host_request_id);
  if (requestId === null) return;
  const userId = gatewayId(row.user_id);
  const tokenId = gatewayId(row.token_id);
  if (mode === 'purge') {
    if (!db.query("SELECT 1 FROM sqlite_schema WHERE name='gateway_audit_deletions'").get()) return;
    for (const table of ['gateway_audit_candidates', 'gateway_audit_deletions']) {
      db.query(
        `DELETE FROM ${table} WHERE source=? AND request_id=?
        AND (?3 IS NULL OR user_id=0 OR user_id=?3) AND (?4 IS NULL OR token_id=0 OR token_id=?4)`,
      ).run(row.source, requestId, userId, tokenId);
    }
    return;
  }
  // The local metadata projection can be truncated at this boundary.
  if (requestId.length === 512 || userId === null || tokenId === null) return;
  db.query(`
    INSERT INTO gateway_audit_deletions VALUES(?,?,?,?,?,?)
    ON CONFLICT(source,request_id,user_id,token_id)
    DO UPDATE SET removed_at=excluded.removed_at,reason=excluded.reason
  `).run(row.source, requestId, userId, tokenId, now, mode);
  db.query(`
    DELETE FROM gateway_audit_deletions
    WHERE (source,request_id,user_id,token_id) IN (
      SELECT source,request_id,user_id,token_id FROM gateway_audit_deletions
      ORDER BY removed_at DESC,source,request_id,user_id,token_id LIMIT -1 OFFSET ?
    )
  `).run(maxDeletions);
}

export class AuditStorage {
  private readonly db: Database;
  readonly source: string;
  readonly maxCandidates: number;

  constructor(private readonly ledger: Ledger) {
    this.db = ledger.db;
    this.source = ledger.config.source;
    this.maxCandidates = Math.max(
      16,
      Math.min(2000, Math.floor(ledger.config.maxStorageBytes / 4000)),
    );
  }

  state(): AuditState {
    const row = this.db
      .query<{ state: string }, [string]>('SELECT state FROM gateway_audit_state WHERE source=?')
      .get(this.source);
    return row ? JSON.parse(row.state) : { ...initialState, gaps: [] };
  }

  private writeState(state: AuditState) {
    this.db
      .query(`
      INSERT INTO gateway_audit_state VALUES(?,?)
      ON CONFLICT(source) DO UPDATE SET state=excluded.state
    `)
      .run(this.source, JSON.stringify(state));
  }

  save(state: AuditState) {
    const cost = 16_384 + 2 * Buffer.byteLength(JSON.stringify(state));
    this.ledger.checkAdmission(cost);
    this.writeState(state);
  }

  private coverageRows(now: number) {
    return this.db
      .query<CoverageRow, [string, number]>(`
        SELECT from_sec,to_sec,observed_at,types FROM gateway_audit_coverage
        WHERE source=? AND observed_at>? ORDER BY from_sec
      `)
      .all(this.source, now - auditRetentionMs);
  }

  coverage(now: number) {
    const windows: (GatewayWindow & { types: GatewayLogType[] })[] = [];
    for (const row of this.coverageRows(now)) {
      const types: GatewayLogType[] = row.types === 3 ? [2, 5] : [5];
      const last = windows.at(-1);
      if (last && last.to === row.from_sec && last.types.length === types.length)
        last.to = row.to_sec;
      else windows.push({ from: row.from_sec, to: row.to_sec, types });
    }
    return windows;
  }

  advanceCoverage(state: AuditState, now: number) {
    const coverage = this.coverage(now);
    const frontier = state.continuousThrough ?? state.anchor;
    if (frontier !== null) {
      const joined = coverage.find(
        (item) => item.types.length === 2 && item.from <= frontier && frontier < item.to,
      );
      if (joined) state.continuousThrough = joined.to;
    }
    if (state.scheduledThrough !== undefined)
      state.scheduledThrough = extendScanThrough(coverage, state.scheduledThrough);
  }

  restoreScheduleCoverage(state: AuditState, floor: number, now: number) {
    if (state.scheduledThrough !== undefined) return state.scheduledThrough;

    const coverage = this.coverage(now);
    let through = extendScanThrough(coverage, state.continuousThrough ?? state.anchor ?? floor);
    const scheduledTo = state.scheduledTo ?? floor;
    // Legacy state tracked both types only. Retained error-only slices can
    // establish an unbroken current scan independently of that old frontier.
    if (
      through < floor &&
      scheduledTo > floor &&
      !state.gaps.some((gap) => gap.from < floor && gap.to > through) &&
      coverage.some((item) => item.types.length === 1 && item.from < scheduledTo && item.to > floor)
    ) {
      const retainedThrough = extendScanThrough(coverage, floor);
      if (retainedThrough >= scheduledTo) through = retainedThrough;
    }
    state.scheduledThrough = through;
    return through;
  }

  commit(
    window: GatewayWindow,
    state: AuditState,
    events: AuditEvent[],
    now: number,
    types: 2 | 3,
  ) {
    const grouped = new Map<string, CandidateRow>();
    for (const event of events) {
      const { requestId, userId, tokenId, createdAt, type, reason } = event;
      const key = JSON.stringify([requestId, userId, tokenId, createdAt, type, reason]);
      const prior = grouped.get(key);
      if (prior) prior.events++;
      else grouped.set(key, { ...event, userId: userId ?? 0, tokenId: tokenId ?? 0, events: 1 });
    }
    this.db
      .transaction(() => {
        const { source } = this;
        const candidates = [...grouped.values()];
        const incoming = [];
        const hasArchive = this.db.query(`
          SELECT 1 FROM requests INDEXED BY requests_host
          WHERE host_request_id=? AND source=? AND user_id=? AND token_id=?
        `);
        for (const candidate of candidates) {
          if (
            candidate.userId &&
            candidate.tokenId &&
            hasArchive.get(
              candidate.requestId,
              source,
              String(candidate.userId),
              String(candidate.tokenId),
            )
          )
            continue;
          incoming.push(candidate);
        }
        incoming.sort(
          (a, b) => b.createdAt - a.createdAt || a.requestId.localeCompare(b.requestId),
        );
        const clipped = incoming.length > this.maxCandidates;
        incoming.length = Math.min(incoming.length, this.maxCandidates);
        const affectedCandidates = this.db
          .query<{ count: number }, [string, number, number, number]>(`
            SELECT count(*) AS count FROM gateway_audit_candidates
            WHERE source=? AND created_at>=? AND created_at<? AND (?=3 OR type=5)
          `)
          .get(source, window.from, window.to, types)!.count;
        this.ledger.checkAdmission(
          32_768 +
            1024 * affectedCandidates +
            incoming.reduce((sum, item) => sum + 1024 + Buffer.byteLength(item.requestId), 0),
        );
        this.db
          .query(`
        DELETE FROM gateway_audit_candidates
        WHERE source=? AND created_at>=? AND created_at<? AND (?=3 OR type=5)
      `)
          .run(source, window.from, window.to, types);
        const insert = this.db.query(
          'INSERT INTO gateway_audit_candidates VALUES(?,?,?,?,?,?,?,?,?)',
        );
        for (const event of incoming) {
          insert.run(
            source,
            event.requestId,
            event.userId,
            event.tokenId,
            event.createdAt,
            event.type,
            event.reason,
            event.events,
            now,
          );
        }
        const dropped = this.db
          .query(`
        DELETE FROM gateway_audit_candidates
        WHERE (source,created_at,request_id,user_id,token_id,type,reason) IN (
          SELECT source,created_at,request_id,user_id,token_id,type,reason
          FROM gateway_audit_candidates ORDER BY observed_at DESC,created_at DESC,source,request_id,user_id,token_id,type,reason
          LIMIT -1 OFFSET ?
        )
      `)
          .run(this.maxCandidates);
        if (clipped || dropped.changes) state.candidatesClippedUntil = now + auditRetentionMs;

        const existing = this.db
          .query<CoverageRow, [string, number, number, number, number]>(`
            DELETE FROM gateway_audit_coverage WHERE source=?1 AND (
              (from_sec<?3 AND to_sec>?2) OR ((from_sec=?3 OR to_sec=?2) AND observed_at=?4 AND types=?5)
            ) RETURNING from_sec,to_sec,observed_at,types
          `)
          .all(source, window.from, window.to, now, types);
        const windows: CoverageRow[] = [
          { from_sec: window.from, to_sec: window.to, observed_at: now, types },
        ];
        for (const row of existing) {
          if (row.to_sec <= window.from || row.from_sec >= window.to) windows.push(row);
          else {
            if (row.from_sec < window.from) windows.push({ ...row, to_sec: window.from });
            if (row.to_sec > window.to) windows.push({ ...row, from_sec: window.to });
          }
        }
        const merged: CoverageRow[] = [];
        for (const row of windows.sort((a, b) => a.from_sec - b.from_sec)) {
          const last = merged.at(-1);
          if (
            last &&
            last.to_sec === row.from_sec &&
            last.observed_at === row.observed_at &&
            last.types === row.types
          )
            last.to_sec = row.to_sec;
          else merged.push(row);
        }
        const putCoverage = this.db.query('INSERT INTO gateway_audit_coverage VALUES(?,?,?,?,?)');
        for (const row of merged)
          putCoverage.run(source, row.from_sec, row.to_sec, row.observed_at, row.types);
        // The durable frontier promises both types. A recheck can reveal that an
        // already-read window only supports error coverage under an attestation.
        if (
          types === 2 &&
          state.continuousThrough !== null &&
          state.anchor !== null &&
          window.to > state.anchor &&
          window.from < state.continuousThrough
        )
          state.continuousThrough = state.anchor < window.from ? window.from : null;
        this.advanceCoverage(state, now);
        this.db
          .query(`
          DELETE FROM gateway_audit_coverage WHERE (source,from_sec) IN (
            SELECT source,from_sec FROM gateway_audit_coverage
            ORDER BY observed_at DESC,source,from_sec DESC LIMIT -1 OFFSET ?
          )
        `)
          .run(maxCoverage);
        this.writeState(state);
      })
      .immediate();
  }

  candidates(window: GatewayWindow, now: number): GatewayAuditCandidate[] {
    const rows = this.db
      .query<
        {
          request_id: string;
          user_id: number;
          token_id: number;
          latest: number;
          events: number;
          types: number;
          reason: GatewayAuditReason;
          deleted: number;
          pending: number;
        },
        [string, number, number, number, number, number]
      >(`
      WITH matches AS (
        SELECT c.request_id,c.user_id,c.token_id,max(c.created_at) AS latest,
          sum(c.events) AS events,max(c.type=2)+2*max(c.type=5) AS types,
          CASE
            WHEN max(c.reason='unverified_identity') THEN 'unverified_identity'
            WHEN max(c.reason='zero_output') THEN 'zero_output'
            WHEN max(c.reason='unknown_scope') THEN 'unknown_scope'
            WHEN max(c.reason='unknown_path') THEN 'unknown_path'
            ELSE 'error_log'
          END AS reason
        FROM gateway_audit_candidates c
        WHERE c.source=?1 AND c.created_at>=?2 AND c.created_at<?3 AND c.observed_at>?4 AND ${noArchive}
        GROUP BY c.request_id,c.user_id,c.token_id
        ORDER BY latest DESC,c.request_id,c.user_id,c.token_id LIMIT ?6
      )
      SELECT m.*,
        EXISTS(SELECT 1 FROM gateway_audit_deletions d WHERE d.source=?1 AND d.request_id=m.request_id
          AND d.user_id=m.user_id AND d.token_id=m.token_id AND d.removed_at>?4) AS deleted,
        EXISTS(SELECT 1 FROM uploads u WHERE u.source=?1 AND u.state='partial' AND u.expires_at>?5
          AND json_extract(u.hint,'$.request_id')=m.request_id) AS pending
      FROM matches m ORDER BY m.latest DESC,m.request_id,m.user_id,m.token_id
    `)
      .all(this.source, window.from, window.to, now - auditRetentionMs, now, this.maxCandidates);
    return rows.map((row) => ({
      requestId: row.request_id,
      userId: row.user_id || null,
      tokenId: row.token_id || null,
      createdAt: row.latest,
      eventCount: row.events,
      types: row.types === 3 ? [2, 5] : row.types === 1 ? [2] : [5],
      reason: row.reason,
      status: row.deleted
        ? 'known_deleted'
        : row.pending
          ? 'upload_pending'
          : 'pending_verification',
    }));
  }
}
