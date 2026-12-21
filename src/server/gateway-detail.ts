import { object } from '../contracts';
import type { GatewayLogResult, GatewayScope } from '../gateway-contracts';
import { LedgerError } from './errors';
import { archivedGatewayDiagnostics } from './gateway-archive';
import {
  boundedNumber,
  comparableEvent,
  type GatewayClient,
  gatewayFailure,
  gatewayId,
  gatewayRequestId,
  verifiedEvent,
} from './gateway-client';
import { bytes, CONTENT_BUDGET, MAX_DOCUMENT_BYTES } from './read-api';
import type { Ledger } from './storage';

const detailPageSize = 50;
const detailPages = 2;
const detailTimeoutMs = 3000;
const maxCacheKeys = 128;
const maxConcurrent = 8;

interface Archive {
  source: string;
  host_request_id: string;
  user_id: string | null;
  token_id: string | null;
  protocol: string;
  completeness: string;
  truncated: number;
  charge_quota: number | null;
  body_length: number;
}

interface Pending {
  controller: AbortController;
  promise: Promise<GatewayLogResult>;
  callers: number;
}

function scopeFor(protocol: string): GatewayScope {
  if (protocol === 'openai_realtime') return 'realtime_connection';
  if (protocol === 'task') return 'async_task';
  return 'request';
}

export class GatewayDetail {
  private readonly cache = new Map<number, { expires: number; result: GatewayLogResult }>();
  private readonly pending = new Map<number, Pending>();

  constructor(
    private readonly store: Ledger,
    private readonly client?: GatewayClient,
    private readonly now = Date.now,
  ) {}

  async lookup(id: number, signal: AbortSignal): Promise<GatewayLogResult> {
    const archive = await this.store.db
      .query<Archive, [number]>(
        'SELECT source,host_request_id,user_id,token_id,protocol,completeness,truncated,charge_quota,body_length FROM requests WHERE id=?',
      )
      .get(id);
    if (!archive) throw new LedgerError(404, 'record_not_found');
    const client = archive.source === this.store.config.source ? this.client : undefined;
    if (client && !signal.aborted) {
      const cached = this.cache.get(id);
      if (cached && cached.expires > this.now()) return cached.result;
      this.cache.delete(id);
    }

    let envelope: unknown;
    let requestId = gatewayRequestId(archive.host_request_id);
    // The archive metadata truncates 512 UTF-16 units. Verify the original for
    // the edge value so it cannot be mistaken for a different full upstream ID.
    if (client && archive.host_request_id.length === 512) {
      envelope = await this.restoreEnvelope(id);
      requestId = gatewayRequestId(object(object(envelope).report).requestId);
    } else if (!signal.aborted && archive.body_length <= MAX_DOCUMENT_BYTES) {
      try {
        envelope = await this.restoreEnvelope(id);
      } catch {
        // The archived diagnostics are optional for this lookup.
      }
    }
    const archived =
      archive.body_length <= MAX_DOCUMENT_BYTES ? archivedGatewayDiagnostics(envelope) : undefined;
    const connectionIssue = this.store.config.gatewayIssue;
    const base: GatewayLogResult = {
      status: 'disabled',
      source: archive.source,
      checkedAt: null,
      scope: scopeFor(archive.protocol),
      events: [],
      difference: null,
      ...(archived && { archived }),
      ...(connectionIssue && { connectionIssue }),
    };
    if (!client) return base;
    if (requestId === null) return { ...base, status: 'missing_request_id' };
    const userId = gatewayId(archive.user_id);
    const tokenId = gatewayId(archive.token_id);
    if (userId === null || tokenId === null) return { ...base, status: 'identity_unverified' };
    if (signal.aborted) return { ...base, status: 'timeout' };

    let pending = this.pending.get(id);
    if (!pending || pending.controller.signal.aborted) {
      if (this.pending.size >= maxConcurrent) return { ...base, status: 'busy' };
      const controller = new AbortController();
      const upstream = AbortSignal.any([controller.signal, AbortSignal.timeout(detailTimeoutMs)]);
      const promise = this.query(client, base, archive, requestId, userId, tokenId, upstream)
        .then((result) => {
          if (!controller.signal.aborted && (result.status === 'ok' || result.status === 'empty')) {
            if (this.cache.size >= maxCacheKeys) {
              const oldest = this.cache.keys().next().value;
              if (oldest !== undefined) this.cache.delete(oldest);
            }
            this.cache.set(id, {
              expires: this.now() + (result.status === 'ok' ? 60_000 : 10_000),
              result,
            });
          }
          return result;
        })
        .finally(() => {
          if (this.pending.get(id)?.controller === controller) this.pending.delete(id);
        });
      pending = { callers: 0, controller, promise };
      this.pending.set(id, pending);
    }
    pending.callers++;
    let onAbort: () => void = () => undefined;
    try {
      const cancelled = new Promise<GatewayLogResult>((resolve) => {
        onAbort = () => resolve({ ...base, status: 'timeout' });
        signal.addEventListener('abort', onAbort, { once: true });
      });
      if (signal.aborted) onAbort();
      return await Promise.race([pending.promise, cancelled]);
    } finally {
      signal.removeEventListener('abort', onAbort);
      if (--pending.callers === 0) pending.controller.abort();
    }
  }

  private async restoreEnvelope(id: number): Promise<unknown> {
    return JSON.parse(Buffer.from(await this.store.restore(id)).toString('utf8'));
  }

  private async query(
    client: GatewayClient,
    base: GatewayLogResult,
    archive: Archive,
    requestId: string,
    userId: number,
    tokenId: number,
    signal: AbortSignal,
  ): Promise<GatewayLogResult> {
    const budget = { bytes: 512 * 1024, rows: 0 };
    const result: GatewayLogResult = { ...base, status: 'ok', events: [] };
    let comparable = true;
    let pageTotal: number | undefined;
    try {
      for (let page = 1; page <= detailPages; page++) {
        const { rows, more, total } = await client.detail(
          requestId,
          page,
          detailPageSize,
          budget,
          signal,
        );
        if (pageTotal !== undefined && pageTotal !== total) result.issue = 'protocol_error';
        pageTotal = total;
        for (const row of rows) {
          if (row.requestId !== requestId) {
            result.issue = 'protocol_error';
            continue;
          }
          const event = verifiedEvent(row, userId, tokenId);
          if (event === 'identity_unverified' || event === 'conflict') {
            result.issue ??= 'identity_unverified';
            continue;
          }
          if (event === 'other_event') {
            comparable = false;
            continue;
          }
          if (event.type === 2 && !comparableEvent(row)) comparable = false;
          result.events.push(event);
        }
        if (!more) break;
        if (page === detailPages) result.issue ??= 'limit';
      }
    } catch (error) {
      result.issue = gatewayFailure(error, signal);
    }
    result.checkedAt = this.now();
    while (result.events.length > 0 && bytes(result) > CONTENT_BUDGET) {
      result.events.pop();
      result.issue ??= 'limit';
    }
    if (result.issue) {
      result.status =
        result.events.length > 0 || result.issue === 'limit' ? 'partial' : result.issue;
      return result;
    }
    if (!result.events.length) {
      result.status = 'empty';
      return result;
    }
    const settlements = result.events.filter((item) => item.type === 2);
    const gatewayQuota = settlements[0]?.quota;
    const archiveQuota = boundedNumber(archive.charge_quota);
    if (
      result.scope === 'request' &&
      settlements.length === 1 &&
      gatewayQuota != null &&
      archiveQuota !== null &&
      archive.completeness === 'complete' &&
      archive.truncated === 0 &&
      comparable
    )
      result.difference = { quota: gatewayQuota - archiveQuota };
    return result;
  }
}
