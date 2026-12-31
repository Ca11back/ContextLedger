import type {
  GatewayAuditCandidate,
  GatewayAuditReason,
  GatewayAuditResult,
  GatewayLogType,
  GatewayWindow,
} from '../gateway-contracts';
import type { Database } from './database';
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
  SELECT 1 FROM requests r
  WHERE r.host_request_id=c.request_id AND r.source=c.source
    AND r.user_id=CAST(NULLIF(c.user_id,0) AS TEXT) AND r.token_id=CAST(NULLIF(c.token_id,0) AS TEXT)
)`;

// Run inside the existing maintenance transaction.
// Expiration needs no PAT and is capped even for a backlog after long downtime.
export async function pruneGatewayAudit(db: Database, now: number) {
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
    changed += (
      await db
        .query(`
      DELETE FROM ${table} WHERE (${key}) IN (
        SELECT ${key} FROM ${table} WHERE ${timestamp}<=? LIMIT 16
      )
    `)
        .run(cutoff)
    ).changes;
  }
  changed += (
    await db
      .query(`
    UPDATE gateway_audit_state
    SET state=jsonb_set(state::jsonb,'{gaps}',coalesce((
      SELECT jsonb_agg(g.value) FROM jsonb_array_elements(state::jsonb->'gaps') g
      WHERE (g.value->>'expiresAt')::bigint>?1
    ),'[]'::jsonb))::text
    WHERE source IN (
      SELECT a.source FROM gateway_audit_state a
      WHERE EXISTS (
        SELECT 1 FROM jsonb_array_elements(a.state::jsonb->'gaps') g
        WHERE (g.value->>'expiresAt')::bigint<=?1
      )
      LIMIT 1
    )
  `)
      .run(now)
  ).changes;
  return changed !== 0;
}

export interface AuditDeletion {
  source: string;
  host_request_id: string;
  user_id: string | null;
  token_id: string | null;
}

/** Called only after the root was deleted, within its existing transaction. */
export async function retainAuditDeletion(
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
    for (const table of ['gateway_audit_candidates', 'gateway_audit_deletions']) {
      await db
        .query(
          `DELETE FROM ${table} WHERE source=? AND request_id=?
        AND (?3::bigint IS NULL OR user_id=0 OR user_id=?3) AND (?4::bigint IS NULL OR token_id=0 OR token_id=?4)`,
        )
        .run(row.source, requestId, userId, tokenId);
    }
    return;
  }
  // The local metadata projection can be truncated at this boundary.
  if (requestId.length === 512 || userId === null || tokenId === null) return;
  await db
    .query(`
    INSERT INTO gateway_audit_deletions VALUES(?,?,?,?,?,?)
    ON CONFLICT(source,request_id,user_id,token_id)
    DO UPDATE SET removed_at=excluded.removed_at,reason=excluded.reason
  `)
    .run(row.source, requestId, userId, tokenId, now, mode);
  await db
    .query(`
    DELETE FROM gateway_audit_deletions
    WHERE (source,request_id,user_id,token_id) IN (
      SELECT source,request_id,user_id,token_id FROM gateway_audit_deletions
      ORDER BY removed_at DESC,source,request_id,user_id,token_id OFFSET ?
    )
  `)
    .run(maxDeletions);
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

  async state(): Promise<AuditState> {
    const row = await this.db
      .query<{ state: string }, [string]>('SELECT state FROM gateway_audit_state WHERE source=?')
      .get(this.source);
    return row ? JSON.parse(row.state) : { ...initialState, gaps: [] };
  }

  private async writeState(state: AuditState) {
    await this.db
      .query(`
      INSERT INTO gateway_audit_state VALUES(?,?)
      ON CONFLICT(source) DO UPDATE SET state=excluded.state
    `)
      .run(this.source, JSON.stringify(state));
  }

  async save(state: AuditState) {
    const cost = 16_384 + 2 * Buffer.byteLength(JSON.stringify(state));
    await this.ledger.checkAdmission(cost);
    await this.writeState(state);
  }

  private async coverageRows(now: number) {
    return await this.db
      .query<CoverageRow, [string, number]>(`
        SELECT from_sec,to_sec,observed_at,types FROM gateway_audit_coverage
        WHERE source=? AND observed_at>? ORDER BY from_sec
      `)
      .all(this.source, now - auditRetentionMs);
  }

  async coverage(now: number) {
    const windows: (GatewayWindow & { types: GatewayLogType[] })[] = [];
    for (const row of await this.coverageRows(now)) {
      const types: GatewayLogType[] = row.types === 3 ? [2, 5] : [5];
      const last = windows.at(-1);
      if (last && last.to === row.from_sec && last.types.length === types.length)
        last.to = row.to_sec;
      else windows.push({ from: row.from_sec, to: row.to_sec, types });
    }
    return windows;
  }

  async advanceCoverage(state: AuditState, now: number) {
    const coverage = await this.coverage(now);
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

  async restoreScheduleCoverage(state: AuditState, floor: number, now: number) {
    if (state.scheduledThrough !== undefined) return state.scheduledThrough;

    const coverage = await this.coverage(now);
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

  async commit(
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
    await this.db.transaction(async () => {
      const { source } = this;
      const candidates = [...grouped.values()];
      // Bind serialized text to avoid a second JSON encoding by the driver.
      const incoming = candidates.length
        ? await this.db
            .query<CandidateRow>(`
        SELECT c.* FROM json_to_recordset(?::text::json) AS c(
          "requestId" text,"userId" bigint,"tokenId" bigint,"createdAt" bigint,
          type integer,reason text,events integer)
        WHERE NOT EXISTS (
          SELECT 1 FROM requests r WHERE c."userId"<>0 AND c."tokenId"<>0
            AND r.host_request_id=c."requestId" AND r.source=?
            AND r.user_id=c."userId"::text AND r.token_id=c."tokenId"::text
        )
        ORDER BY (reason='positive_output') DESC,"createdAt" DESC,"requestId"`)
            .all(JSON.stringify(candidates), source)
        : [];
      const clipped = incoming.length > this.maxCandidates;
      incoming.length = Math.min(incoming.length, this.maxCandidates);
      const affectedCandidates = (await this.db
        .query<{ count: number }, [string, number, number, number]>(`
            SELECT count(*) AS count FROM gateway_audit_candidates
            WHERE source=? AND created_at>=? AND created_at<? AND (?=3 OR type=5)
          `)
        .get(source, window.from, window.to, types))!.count;
      await this.ledger.checkAdmission(
        32_768 +
          1024 * affectedCandidates +
          incoming.reduce((sum, item) => sum + 1024 + Buffer.byteLength(item.requestId), 0),
      );
      await this.db
        .query(`
        DELETE FROM gateway_audit_candidates
        WHERE source=? AND created_at>=? AND created_at<? AND (?=3 OR type=5)
      `)
        .run(source, window.from, window.to, types);
      if (incoming.length) {
        await this.db
          .query(`INSERT INTO gateway_audit_candidates
          VALUES ${incoming.map(() => '(?,?,?,?,?,?,?,?,?)')}`)
          .run(
            ...incoming.flatMap((event) => [
              source,
              event.requestId,
              event.userId,
              event.tokenId,
              event.createdAt,
              event.type,
              event.reason,
              event.events,
              now,
            ]),
          );
      }
      const dropped = await this.db
        .query(`
        DELETE FROM gateway_audit_candidates
        WHERE (source,created_at,request_id,user_id,token_id,type,reason) IN (
          SELECT source,created_at,request_id,user_id,token_id,type,reason
          FROM gateway_audit_candidates c
          ORDER BY (reason='positive_output' AND observed_at>? AND ${noArchive}) DESC,
            observed_at DESC,created_at DESC,source,request_id,user_id,token_id,type,reason
          OFFSET ?
        )
      `)
        .run(now - auditRetentionMs, this.maxCandidates);
      if (clipped || dropped.changes) state.candidatesClippedUntil = now + auditRetentionMs;

      const existing = await this.db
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
        await putCoverage.run(source, row.from_sec, row.to_sec, row.observed_at, row.types);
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
      await this.advanceCoverage(state, now);
      await this.db
        .query(`
          DELETE FROM gateway_audit_coverage WHERE (source,from_sec) IN (
            SELECT source,from_sec FROM gateway_audit_coverage
            ORDER BY observed_at DESC,source,from_sec DESC OFFSET ?
          )
        `)
        .run(maxCoverage);
      await this.writeState(state);
    });
  }

  async candidates(window: GatewayWindow | null, now: number): Promise<GatewayAuditCandidate[]> {
    const rows = await this.db
      .query<
        {
          request_id: string;
          user_id: number;
          token_id: number;
          latest: number;
          events: number;
          types: number;
          reason: GatewayAuditReason;
          deleted: boolean;
          pending: boolean;
        },
        [string, number | null, number | null, number, number, number]
      >(`
      WITH matches AS (
        SELECT c.request_id,c.user_id,c.token_id,max(c.created_at) AS latest,
          sum(c.events) AS events,bool_or(c.type=2)::int+2*bool_or(c.type=5)::int AS types,
          CASE
            WHEN bool_or(c.reason='unverified_identity') THEN 'unverified_identity'
            WHEN bool_or(c.reason='positive_output') THEN 'positive_output'
            WHEN bool_or(c.reason='zero_output') THEN 'zero_output'
            WHEN bool_or(c.reason='unknown_scope') THEN 'unknown_scope'
            WHEN bool_or(c.reason='unknown_path') THEN 'unknown_path'
            ELSE 'error_log'
          END AS reason
        FROM gateway_audit_candidates c
        WHERE c.source=?1 AND (?2::bigint IS NULL OR (c.created_at>=?2 AND c.created_at<?3))
          AND c.observed_at>?4 AND ${noArchive}
        GROUP BY c.request_id,c.user_id,c.token_id
      ), candidates AS (
        SELECT m.*,
          EXISTS(SELECT 1 FROM gateway_audit_deletions d WHERE d.source=?1 AND d.request_id=m.request_id
            AND d.user_id=m.user_id AND d.token_id=m.token_id AND d.removed_at>?4) AS deleted,
          EXISTS(SELECT 1 FROM uploads u WHERE u.source=?1 AND u.state='partial' AND u.expires_at>?5
            AND (u.hint::json->>'request_id')=m.request_id) AS pending
        FROM matches m
      )
      SELECT * FROM candidates
      ORDER BY (reason='positive_output' AND NOT deleted AND NOT pending) DESC,
        (reason='zero_output'),latest DESC,request_id,user_id,token_id LIMIT ?6
    `)
      .all(
        this.source,
        window?.from ?? null,
        window?.to ?? null,
        now - auditRetentionMs,
        now,
        this.maxCandidates,
      );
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
