import { safeArchivedAmount } from '../archived-cost-contracts';
import {
  type ActivityMetric,
  API_RESPONSE_MAX_BYTES,
  type AuditTimeSource,
  type ConversationActivity,
  type ConversationActivityDay,
  MAX_ACTIVITY_TIMESTAMP,
} from '../conversation-contracts';
import { safeAmountSql } from './archived-cost';
import { bad, bytes, integer } from './read-api';

export const DAY_MS = 86_400_000;
const MAX_ACTIVITY_WINDOW = 94 * DAY_MS;

function activityClock(zone: string | null) {
  if (!zone || zone.length > 128) bad();
  try {
    return new Intl.DateTimeFormat('en-US', {
      timeZone: zone,
      calendar: 'iso8601',
      numberingSystem: 'latn',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      hourCycle: 'h23',
    });
  } catch (error) {
    if (error instanceof RangeError) bad();
    throw error;
  }
}

export function activityBucket(clock: Intl.DateTimeFormat, auditAt: number) {
  const parts = Object.fromEntries(clock.formatToParts(auditAt).map((p) => [p.type, p.value]));
  return {
    date: `${parts.year!.padStart(4, '0')}-${parts.month}-${parts.day}`,
    hour: +parts.hour!,
  };
}

export function auditTimeSource(startedAt: number | null): AuditTimeSource {
  return startedAt === null ? 'received' : 'started';
}

export interface ActivityDb {
  audit_at: number;
  report_started_at: number | null;
  amount: number | null;
  missing: number | boolean;
  requests?: number;
  fallback?: number;
}

export function activityMetric(params: URLSearchParams): ActivityMetric {
  const metric = params.get('metric') ?? 'requests';
  if (metric !== 'requests' && metric !== 'tokens' && metric !== 'usd' && metric !== 'quota') bad();
  return metric;
}

export function safeTokenSql(column: string) {
  return `CASE WHEN ${column} BETWEEN 0 AND ${Number.MAX_SAFE_INTEGER}
    AND ${column}=trunc(${column}) THEN ${column} END`;
}

export function activityMetricColumns(metric: ActivityMetric, tokenEligible = 'TRUE') {
  switch (metric) {
    case 'requests':
      return 'NULL::double precision AS amount,false AS missing';
    case 'tokens': {
      const input = safeTokenSql('r.input_total_tokens');
      const output = safeTokenSql('r.output_tokens');
      return `CASE WHEN ${tokenEligible} THEN coalesce((${input})+(${output}),${input},${output}) END AS amount,
        (${tokenEligible}) AND ((${input}) IS NULL OR (${output}) IS NULL) AS missing`;
    }
    case 'usd':
    case 'quota': {
      const amount = safeAmountSql(metric === 'usd' ? 'r.charge_usd' : 'r.charge_quota');
      return `(${amount}) AS amount,(${amount}) IS NULL AS missing`;
    }
  }
}

export function activityDays(
  clock: Intl.DateTimeFormat,
  rows: Iterable<ActivityDb>,
  metric: ActivityMetric,
): ConversationActivity {
  const counts = new Map<string, ConversationActivityDay>();
  for (const row of rows) {
    const { date, hour } = activityBucket(clock, row.audit_at);
    let day = counts.get(date);
    if (!day) {
      day = {
        date,
        hours: Array<number>(24).fill(0),
        ...(metric !== 'requests' && { metricHours: Array<number | null>(24).fill(null) }),
      };
      counts.set(date, day);
    }
    day.hours[hour]! += row.requests ?? 1;
    if (row.fallback ?? row.report_started_at === null) {
      day.fallbackHours ??= Array<number>(24).fill(0);
      day.fallbackHours[hour]! += row.fallback ?? 1;
    }
    if (row.missing) {
      day.missingHours ??= Array<number>(24).fill(0);
      day.missingHours[hour]! += Number(row.missing);
    }
    if (row.amount !== null && day.metricHours) {
      day.metricHours[hour] = (day.metricHours[hour] ?? 0) + row.amount;
    }
  }
  const result = {
    days: [...counts.keys()].sort().map((date) => {
      const day = counts.get(date)!;
      if (day.metricHours) day.metricHours = day.metricHours.map(safeArchivedAmount);
      return day;
    }),
  };
  // Keep a dense calendar within the JSON budget even when fees use long fractional encodings.
  if ((metric === 'usd' || metric === 'quota') && bytes(result) > API_RESPONSE_MAX_BYTES) {
    for (const day of result.days) {
      day.metricHours = day.metricHours?.map((value) =>
        value === null ? null : (safeArchivedAmount(Number(value.toPrecision(9))) ?? value),
      );
    }
  }
  return result;
}

export function activityRange(params: URLSearchParams, overview = false) {
  if (overview && params.has('span')) {
    if (params.get('span') !== 'all' || params.has('from') || params.has('to')) bad();
    const zone = params.get('zone');
    const before = integer(
      params.get('before'),
      MAX_ACTIVITY_TIMESTAMP + 1,
      1,
      MAX_ACTIVITY_TIMESTAMP + 1,
    );
    return { from: 0, to: before - 1, zone, clock: activityClock(zone) };
  }
  if (params.has('before') || params.has('span')) bad();
  const from = integer(params.get('from'), -1, 0, MAX_ACTIVITY_TIMESTAMP);
  const to = integer(params.get('to'), -1, 0, MAX_ACTIVITY_TIMESTAMP);
  if (from < 0 || to < from || to - from >= MAX_ACTIVITY_WINDOW) bad();
  const zone = params.get('zone');
  const clock = activityClock(zone);
  return { from, to, zone, clock };
}
