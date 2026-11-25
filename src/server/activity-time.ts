import { type ConversationActivity, MAX_ACTIVITY_TIMESTAMP } from '../conversation-contracts';
import { bad, integer } from './read-api';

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

export function activityBucket(clock: Intl.DateTimeFormat, receivedAt: number) {
  const parts = Object.fromEntries(clock.formatToParts(receivedAt).map((p) => [p.type, p.value]));
  return { date: `${parts.year.padStart(4, '0')}-${parts.month}-${parts.day}`, hour: +parts.hour };
}

export function activityDays(
  clock: Intl.DateTimeFormat,
  rows: Iterable<{ received_at: number }>,
): ConversationActivity {
  const counts = new Map<string, number[]>();
  for (const row of rows) {
    const { date, hour } = activityBucket(clock, row.received_at);
    let hours = counts.get(date);
    if (!hours) {
      hours = Array<number>(24).fill(0);
      counts.set(date, hours);
    }
    hours[hour]++;
  }
  return { days: [...counts.keys()].sort().map((date) => ({ date, hours: counts.get(date)! })) };
}

export function activityRange(params: URLSearchParams) {
  const from = integer(params.get('from'), -1, 0, MAX_ACTIVITY_TIMESTAMP);
  const to = integer(params.get('to'), -1, 0, MAX_ACTIVITY_TIMESTAMP);
  if (from < 0 || to < from || to - from >= MAX_ACTIVITY_WINDOW) bad();
  const zone = params.get('zone');
  const clock = activityClock(zone);
  return { from, to, zone, clock };
}
