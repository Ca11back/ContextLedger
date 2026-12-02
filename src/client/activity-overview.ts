import { MAX_ACTIVITY_TIMESTAMP } from '../conversation-contracts';
import { civilDay } from './activity';
import { customDates } from './dates';
import type { ActivityRange } from './queries';

export const overviewMaxDays = 92;

export function overviewDates(start: string, end: string) {
  const range = customDates(start, end);
  if (range?.from === undefined || range.to === undefined) return null;
  const { from, to } = range;
  if (to > MAX_ACTIVITY_TIMESTAMP) return null;
  if (civilDay(to) - civilDay(from) >= overviewMaxDays * 86_400_000) return null;
  return { from, to };
}

export function overviewDayRange(range: ActivityRange, date: string): ActivityRange | null {
  const day = customDates(date, date);
  if (day?.from === undefined || day.to === undefined) return null;
  const from = Math.max(range.from, day.from);
  const to = Math.min(range.to, day.to);
  return from <= to ? { from, to, zone: range.zone } : null;
}
