import type { GatewayAuditResult, GatewayWindow } from '../gateway-contracts';
import { LedgerError } from './errors';
import { type AuditGap, AuditStorage, auditRetentionMs } from './gateway-audit-storage';
import { type GatewayClient, gatewayFailure, maxGatewayTimestamp } from './gateway-client';
import { bytes, CONTENT_BUDGET } from './read-api';
import type { Ledger } from './storage';

export const auditIntervalMs = 15 * 60_000;
const maturitySeconds = 300;
const overlapSeconds = 300;
const sliceSeconds = 300;
const maxWindowSeconds = 86_400;
const maxGaps = 512;
const saturationBackoffMs = 60 * 60_000;
const failureMaxDelayMs = 6 * auditIntervalMs;
const rowLimit = 10_000;
const byteLimit = 16 * 1024 * 1024;
const auditTimeoutMs = 10_000;
const exportLimit = 48;
const visibleWindows = 128;
const visibleCandidates = 100;
type ScanOrigin = NonNullable<GatewayAuditResult['runOrigin']>;

function overlaps(a: GatewayWindow, b: GatewayWindow) {
  return a.from < b.to && a.to > b.from;
}

function windowSeconds(now: number) {
  return Math.floor(now / 1000);
}

function withinScheduledHours(
  now: number,
  hours: NonNullable<GatewayClient['config']['activeHours']>,
) {
  const output = new Intl.DateTimeFormat('en-GB', {
    timeZone: hours.zone,
    hourCycle: 'h23',
    hour: '2-digit',
    minute: '2-digit',
  }).formatToParts(now);
  const minute =
    Number(output.find(({ type }) => type === 'hour')?.value) * 60 +
    Number(output.find(({ type }) => type === 'minute')?.value);
  return hours.from < hours.to
    ? minute >= hours.from && minute < hours.to
    : minute >= hours.from || minute < hours.to;
}

function removeGap(gaps: AuditGap[], completed: GatewayWindow) {
  return gaps.flatMap((gap) => {
    if (!overlaps(gap, completed)) return [gap];
    const remaining: AuditGap[] = [];
    if (gap.from < completed.from) remaining.push({ ...gap, to: completed.from });
    if (gap.to > completed.to) remaining.push({ ...gap, from: completed.to });
    return remaining;
  });
}

function addWindow(gaps: AuditGap[], window: GatewayWindow, now: number) {
  const added: AuditGap[] = [];
  let from = window.from;
  for (const gap of gaps) {
    if (gap.to <= from || gap.from >= window.to) continue;
    if (gap.from > from)
      added.push({ from, to: gap.from, expiresAt: now + auditRetentionMs, retryAt: 0 });
    from = Math.max(from, gap.to);
  }
  if (from < window.to)
    added.push({ from, to: window.to, expiresAt: now + auditRetentionMs, retryAt: 0 });
  if (gaps.length + added.length > maxGaps) return null;
  return [...gaps, ...added].sort((a, b) => a.from - b.from);
}

export class GatewayAudit {
  private running = false;
  private readonly storage?: AuditStorage;

  constructor(
    private readonly store: Ledger,
    private readonly client?: GatewayClient,
    private readonly now = Date.now,
    private readonly limits = {
      rows: rowLimit,
      bytes: byteLimit,
      timeoutMs: auditTimeoutMs,
      exports: exportLimit,
    },
  ) {
    if (client) this.storage = new AuditStorage(store);
  }

  async view(): Promise<GatewayAuditResult> {
    const now = this.now();
    const state = await this.storage?.state();
    const config = this.client?.config;
    const checked = config?.consumptionDisabledAt;
    const disabledAt = checked !== undefined && checked <= now ? checked : null;
    const retryAt = state?.retryAt ?? 0;
    const result: GatewayAuditResult = {
      status: state ? state.status : 'disabled',
      issue: state?.issue,
      ...(this.store.config.gatewayIssue && { connectionIssue: this.store.config.gatewayIssue }),
      source: this.store.config.source,
      window: state?.window ?? null,
      checkedAt: state?.checkedAt ?? null,
      scheduleEnabled: config?.auditEnabled ?? false,
      runOrigin: state?.runOrigin ?? null,
      coverage: [],
      continuousFrom: state?.continuousThrough != null ? state.anchor : null,
      continuousThrough: state?.continuousThrough ?? null,
      expiredGap: state?.expiredGap ?? null,
      nextRetryAt: config?.auditEnabled && retryAt > now ? retryAt : null,
      consumption:
        disabledAt !== null
          ? 'confirmed_disabled'
          : state?.observedConsumptionAt != null &&
              state.observedConsumptionAt > now - auditRetentionMs
            ? 'observed'
            : 'unknown',
      consumptionConfirmedAt: disabledAt,
      candidates: [],
      truncated: (state?.candidatesClippedUntil ?? 0) > now,
      limits: {
        retentionSeconds: auditRetentionMs / 1000,
        candidates: this.storage?.maxCandidates ?? 0,
      },
      gaps: [],
    };
    if (!state || !this.storage) return result;
    result.coverage = await this.storage.coverage(now);
    result.gaps = state.gaps
      .filter((gap) => gap.expiresAt > now)
      .map(({ from, to, retryAt }) => ({ from, to, reason: retryAt ? 'saturated' : 'pending' }));
    if (state.window)
      result.candidates = await this.storage.candidates(
        state.runOrigin === 'scheduled' ? null : state.window,
        now,
      );
    if (
      result.candidates.length > visibleCandidates ||
      result.coverage.length > visibleWindows ||
      result.gaps.length > visibleWindows
    ) {
      result.truncated = true;
      result.candidates.length = Math.min(result.candidates.length, visibleCandidates);
      result.coverage = result.coverage.slice(-visibleWindows);
      result.gaps.length = Math.min(result.gaps.length, visibleWindows);
    }
    let size = bytes(result);
    while (result.candidates.length > 0 && size > CONTENT_BUDGET) {
      size -= bytes(result.candidates.pop()) + 1;
      result.truncated = true;
    }
    return result;
  }

  compare(window: GatewayWindow, signal: AbortSignal): Promise<GatewayAuditResult> {
    if (
      !Number.isSafeInteger(window.from) ||
      !Number.isSafeInteger(window.to) ||
      window.from < 1 ||
      window.to <= window.from ||
      window.to - window.from > maxWindowSeconds ||
      window.to > Math.min(maxGatewayTimestamp, windowSeconds(this.now()) + 1)
    )
      throw new LedgerError(400, 'invalid_gateway_window');
    return this.run(window, 'manual', signal);
  }

  async tick(): Promise<GatewayAuditResult | undefined> {
    const config = this.client?.config;
    if (!config?.auditEnabled || !this.storage || this.running) return;
    const now = this.now();
    if (config.activeHours && !withinScheduledHours(now, config.activeHours)) return;
    const state = await this.storage.state();
    if (state.retryAt && state.retryAt > now) return;
    const to = windowSeconds(now) - maturitySeconds;
    const floor = Math.max(1, to - auditRetentionMs / 1000);
    const from = Math.max(
      floor,
      state.scheduledTo === null ? to - auditIntervalMs / 1000 : state.scheduledTo - overlapSeconds,
    );
    if (
      to <= from ||
      (state.scheduledTo !== null &&
        to <= state.scheduledTo &&
        !state.gaps.some(
          (gap) => gap.retryAt <= now && gap.expiresAt > now && gap.from < to && gap.to > floor,
        ))
    )
      return;
    return this.run({ from, to }, 'scheduled');
  }

  private async run(
    window: GatewayWindow,
    origin: ScanOrigin,
    caller?: AbortSignal,
  ): Promise<GatewayAuditResult> {
    if (!this.storage || !this.client) return await this.view();
    if (this.running) return { ...(await this.view()), status: 'busy' };
    const now = this.now();
    const storage = this.storage;
    const client = this.client;

    const controller = new AbortController();
    const timeout = AbortSignal.timeout(this.limits.timeoutMs);
    const signal = AbortSignal.any(
      caller ? [controller.signal, timeout, caller] : [controller.signal, timeout],
    );
    const budget = { bytes: this.limits.bytes, rows: this.limits.rows };
    let calls = 0;
    function dueGap(gap: AuditGap) {
      return gap.retryAt <= now;
    }
    this.running = true;
    let state: Awaited<ReturnType<typeof storage.state>> | undefined;
    try {
      state = await storage.state();
      let retained = state.gaps.filter((gap) => gap.expiresAt > now);
      state.anchor ??= window.from;
      if (origin === 'scheduled') {
        const floor = Math.max(1, window.to - auditRetentionMs / 1000);
        retained = removeGap(retained, { from: 1, to: floor });
        if (state.scheduledTo === null) {
          state.scheduledThrough = window.from;
          if (state.anchor !== window.from) {
            state.anchor = window.from;
            state.continuousThrough = null;
          }
        } else {
          const frontier = await storage.restoreScheduleCoverage(state, floor, now);
          if (frontier < floor) {
            // Start a new proof at the catch-up floor and retain the break in the old one.
            const from = state.expiredGap?.to === frontier ? state.expiredGap.from : frontier;
            state.expiredGap = { from, to: floor };
            state.scheduledThrough = floor;
            state.anchor = floor;
            state.continuousThrough = null;
            await storage.advanceCoverage(state, now);
            window = { ...window, from: Math.min(window.from, state.scheduledThrough) };
          }
        }
        state.scheduledTo = Math.max(state.scheduledTo ?? 0, window.to);
      }
      const gaps = addWindow(retained, window, now);
      if (!gaps)
        return { ...(await this.view()), status: 'partial', issue: 'limit', truncated: true };
      state.gaps = gaps;
      const range =
        origin === 'scheduled'
          ? {
              from: Math.min(
                gaps.find((gap) => gap.from < window.to && dueGap(gap))?.from ?? window.from,
                window.from,
              ),
              to: window.to,
            }
          : window;
      state.window = range;
      state.checkedAt = now;
      state.runOrigin = origin;
      state.status = 'partial';
      state.issue = undefined;
      await storage.save(state);
      const disabledAt = client.config.consumptionDisabledAt;
      const disabledFrom =
        disabledAt !== undefined && disabledAt <= now ? windowSeconds(disabledAt) : null;
      while (budget.rows > 0 && budget.bytes > 0) {
        const next = state.gaps.find((gap) => overlaps(gap, range) && dueGap(gap));
        if (!next) break;
        const from = Math.max(next.from, range.from);
        const slice = {
          from,
          to: Math.min(
            from + sliceSeconds,
            next.to,
            range.to,
            disabledFrom !== null && from < disabledFrom ? disabledFrom : range.to,
          ),
        };
        const types = disabledFrom !== null && from >= disabledFrom ? 2 : 3;
        if (calls + (types === 3 ? 2 : 1) > this.limits.exports) break;
        const hadFullBudget =
          budget.rows === this.limits.rows && budget.bytes === this.limits.bytes;
        try {
          signal.throwIfAborted();
          const events = [];
          if (types === 3) {
            calls++;
            const consumption = await client.export(slice, 2, budget, signal);
            if (consumption.rowCount) state.observedConsumptionAt = now;
            events.push(...consumption.events);
          }
          calls++;
          const errors = await client.export(slice, 5, budget, signal);
          signal.throwIfAborted();
          events.push(...errors.events);
          const updated = {
            ...state,
            gaps: removeGap(state.gaps, slice),
          };
          await storage.commit(slice, updated, events, now, types);
          Object.assign(state, updated);
        } catch (error) {
          if (error instanceof LedgerError) throw error;
          const issue = gatewayFailure(error, signal);
          if (issue !== 'limit') {
            state.issue = issue;
            break;
          }
          const midpoint = Math.floor((slice.from + slice.to) / 2);
          const remainder = removeGap(state.gaps, slice);
          if (slice.to - slice.from > 1) {
            remainder.push({ ...next, from: slice.from, to: midpoint, retryAt: 0 });
            remainder.push({ ...next, from: midpoint, to: slice.to, retryAt: 0 });
          } else if (hadFullBudget) {
            remainder.push({
              ...slice,
              retryAt: now + saturationBackoffMs,
              expiresAt: next.expiresAt,
            });
          } else {
            state.issue = 'limit';
            break;
          }
          if (remainder.length > maxGaps) {
            state.issue = 'limit';
            break;
          }
          state.gaps = remainder.sort((a, b) => a.from - b.from);
          await storage.save(state);
        }
      }
      const remaining = state.gaps.some((gap) => overlaps(gap, range));
      if (state.issue && state.issue !== 'limit') {
        const callerCancelled = state.issue === 'timeout' && caller?.aborted && !timeout.aborted;
        if (!callerCancelled) {
          state.failures = (state.failures ?? 0) + 1;
          state.retryAt =
            now + Math.min(failureMaxDelayMs, 60_000 * 2 ** Math.min(8, state.failures - 1));
        }
      } else {
        state.failures = 0;
        state.retryAt = undefined;
      }
      const anyCovered = (await storage.coverage(now)).some((covered) => overlaps(covered, range));
      if (state.issue && state.issue !== 'limit') {
        state.status = anyCovered ? 'partial' : state.issue;
      } else if (remaining) {
        state.status = 'partial';
        state.issue ??= 'limit';
      } else {
        state.status = 'ok';
      }
      await storage.save(state);
      return await this.view();
    } catch (error) {
      if (error instanceof LedgerError && error.code === 'storage_pressure')
        return {
          ...(await this.view()),
          window: state?.window ?? window,
          status: 'partial',
          issue: 'storage_budget',
        };
      throw error;
    } finally {
      controller.abort();
      this.running = false;
    }
  }
}
