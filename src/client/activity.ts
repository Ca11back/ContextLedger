import { safeArchivedAmount } from '../archived-cost-contracts';
import type { ActivityMetric, ConversationActivity } from '../conversation-contracts';
import { count, formatTokens, usd } from './format';

const DAY_MS = 86_400_000;
const WINDOW_MONTHS = 3;
const emptyHours = Array.from({ length: 24 }, () => 0);

export const weekdays = ['一', '二', '三', '四', '五', '六', '日'];
export const hours = Array.from({ length: 24 }, (_, hour) => hour);
export const heatLevels = ['0', '1–3', '4–7', '8–12', '13+'];

export function hourLabel(hour: number) {
  return String(hour).padStart(2, '0');
}

export function heatLevel(value: number) {
  if (value === 0) return 0;
  if (value <= 3) return 1;
  if (value <= 7) return 2;
  if (value <= 12) return 3;
  return 4;
}

function localMonth(at: number) {
  const date = new Date(at);
  return date.getFullYear() * 12 + date.getMonth();
}

function monthStart(month: number) {
  return new Date(Math.floor(month / 12), month % 12, 1).getTime();
}

export function activityWindow(firstAt: number, lastAt: number, page: number) {
  const latest = localMonth(lastAt);
  const lastPage = Math.floor((latest - localMonth(firstAt)) / WINDOW_MONTHS);
  const current = Math.min(page, lastPage);
  const end = latest + 1 - current * WINDOW_MONTHS;
  return {
    from: Math.max(firstAt, monthStart(end - WINDOW_MONTHS)),
    to: Math.min(lastAt, monthStart(end) - 1),
    page: current,
    lastPage,
  };
}

/** Use UTC as a coordinate for civil date arithmetic so clock shifts do not move calendar cells. */
export function civilDay(at: number) {
  const local = new Date(at);
  return Date.UTC(local.getFullYear(), local.getMonth(), local.getDate());
}

export interface Bucket {
  requests: number;
  fallback: number;
  value: number | null;
  missing: number;
}

export function combine(buckets: Bucket[]): Bucket {
  let requests = 0,
    fallback = 0,
    missing = 0,
    value: number | null = null;
  for (const bucket of buckets) {
    requests += bucket.requests;
    fallback += bucket.fallback;
    missing += bucket.missing;
    if (bucket.requests && bucket.value !== null) value = (value ?? 0) + bucket.value;
  }
  return { requests, fallback, missing, value: requests ? safeArchivedAmount(value) : 0 };
}

export interface ActivityDay {
  date: string;
  day: number;
  weekday: number;
  hours: Bucket[];
  total: Bucket;
}

export const metricNames = {
  requests: '请求数',
  tokens: 'Token',
  usd: '费用 (USD)',
  quota: '费用 (quota)',
} as const;
export function metricLabel(metric: ActivityMetric, bucket: Bucket) {
  const { value, requests, missing, fallback } = bucket;
  const detail =
    metric === 'requests'
      ? ''
      : value === null
        ? ' · 未知'
        : ' · ' +
          (missing ? '已知 ' : '') +
          (metric === 'usd'
            ? usd(value)
            : count(value) + (metric === 'tokens' ? ' Token' : ' quota'));
  return (
    count(requests) +
    ' 条请求' +
    detail +
    (missing ? ' · ' + count(missing) + ' 条数据不全' : '') +
    (fallback ? ' · ' + count(fallback) + ' 条按收录时间' : '')
  );
}
export function metricShort(metric: ActivityMetric, { value, missing, requests }: Bucket) {
  if (!requests) return '0';
  if (value === null) return '—';
  const prefix = missing ? '≥' : '';
  if (metric === 'usd') return prefix + usd(value);
  if (metric === 'tokens') return prefix + formatTokens(value);
  return prefix + count(value);
}
export function intensity(metric: ActivityMetric, bucket: Bucket, peak: number) {
  if (bucket.value === null) return 'unknown';
  if (metric === 'requests') return heatLevel(bucket.value);
  if (!bucket.value || !peak) return 0;
  return Math.min(4, Math.ceil(4 * Math.sqrt(Math.abs(bucket.value) / peak)));
}

export function activityCalendar(
  from: number,
  to: number,
  activity: ConversationActivity,
  metric: ActivityMetric = 'requests',
  all = false,
) {
  const byDate = new Map(activity.days.map((row) => [row.date, row]));
  const months = new Map<string, ActivityDay[]>();
  const days: ActivityDay[] = [];
  let latestActive: ActivityDay | undefined;
  let maxHourly = 0;
  // Full history renders only occupied months, with their empty calendar cells.
  const spans = all
    ? Array.from(new Set(activity.days.map((row) => row.date.slice(0, 7))), (month) => {
        const start = Date.parse(month + '-01T00:00:00Z');
        const end = new Date(start);
        end.setUTCMonth(end.getUTCMonth() + 1);
        return [start, end.getTime() - DAY_MS] as const;
      })
    : [[civilDay(from), civilDay(to)] as const];
  for (const [first, last] of spans)
    for (let at = first; at <= last; at += DAY_MS) {
      const civil = new Date(at);
      const date = civil.toISOString().slice(0, 10);
      const month = date.slice(0, -3);
      const day = civil.getUTCDate();
      const weekday = (civil.getUTCDay() + 6) % 7;
      const row = byDate.get(date);
      const hours = (row?.hours ?? emptyHours).map((requests, hour) => {
        const value =
          !requests || metric === 'requests' ? requests : (row?.metricHours?.[hour] ?? null);
        maxHourly = Math.max(maxHourly, Math.abs(value ?? 0));
        return {
          requests,
          value,
          missing: row?.missingHours?.[hour] ?? 0,
          fallback: row?.fallbackHours?.[hour] ?? 0,
        };
      });
      const entry = { date, day, weekday, hours, total: combine(hours) };
      const monthDays = months.get(month) ?? [];
      monthDays.push(entry);
      months.set(month, monthDays);
      days.push(entry);
      if (entry.total.requests) latestActive = entry;
    }
  const weekdays = Array.from({ length: 7 }, (_, index) => {
    const rows = days.filter((day) => day.weekday === index);
    return hours.map((hour) => combine(rows.map((day) => day.hours[hour]!)));
  });
  const peak = (buckets: Bucket[]) =>
    buckets.reduce((peak, b) => Math.max(peak, Math.abs(b.value ?? 0)), 0);
  const daily = days.map((day) => day.total);
  return {
    metric,
    months,
    days,
    weekdays,
    maxHourly,
    maxDaily: peak(daily),
    maxWeekday: peak(weekdays.flat()),
    total: combine(daily),
    latestActive,
  };
}
export type Calendar = ReturnType<typeof activityCalendar>;
