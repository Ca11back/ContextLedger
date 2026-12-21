import * as z from 'zod/mini';
import { MAX_ACTIVITY_TIMESTAMP } from '../conversation-contracts';
import { civilDay } from './activity';
import { customDates, recentDays } from './dates';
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

const id = z.catch(
  z.optional(
    z.pipe(
      z.pipe(z.union([z.number(), z.string()]), z.transform(String)),
      z.string().check(z.maxLength(256)),
    ),
  ),
  undefined,
);
const date = z.catch(z.optional(z.string().check(z.regex(/^\d{4}-\d{2}-\d{2}$/))), undefined);
const filters = z.object({
  start: date,
  end: date,
  span: z.catch(z.optional(z.literal('all')), undefined),
  source: id,
  userId: id,
  tokenId: id,
  day: date,
  preview: date,
  sort: z.catch(z.optional(z.enum(['tokens', 'cost', 'recent'])), undefined),
  metric: z.catch(z.optional(z.enum(['requests', 'tokens', 'quota', 'usd'])), undefined),
});
export type OverviewSearch = z.output<typeof filters>;
export function validateOverviewSearch(input: Record<string, unknown>): OverviewSearch {
  const s = filters.parse(input);
  if (s.span || !s.start || !s.end || !overviewDates(s.start, s.end)) {
    delete s.start;
    delete s.end;
  }
  if (!s.source || s.userId === undefined) {
    delete s.source;
    delete s.userId;
    delete s.tokenId;
  }
  const range = overviewRange(s);
  if (s.day && !overviewDayRange(range, s.day)) delete s.day;
  if (s.preview && !overviewDayRange(range, s.preview)) delete s.preview;
  return s;
}
export function overviewRange(s: OverviewSearch): ActivityRange {
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  if (s.span === 'all') return { from: 0, to: MAX_ACTIVITY_TIMESTAMP, span: 'all', zone };
  return { ...((s.start && s.end ? overviewDates(s.start, s.end) : null) ?? recentDays(30)), zone };
}
