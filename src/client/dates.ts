export type DateRange = { from?: number; to?: number };

export const datePresets = [
  { days: 1, label: '今天' },
  { days: 7, label: '最近 7 天' },
  { days: 30, label: '最近 30 天' },
] as const;

export function matchesDatePreset({ from, to }: DateRange, days: number, now?: Date) {
  const bounds = recentDays(days, now);
  return bounds.from === from && bounds.to === to;
}

/** Browser-local calendar days, including across daylight-saving changes. */
export function recentDays(days: number, now = new Date()): Required<DateRange> {
  const year = now.getFullYear();
  const month = now.getMonth();
  const day = now.getDate();
  return {
    from: new Date(year, month, day - (days - 1)).getTime(),
    to: new Date(year, month, day + 1).getTime() - 1,
  };
}

export function calendarDate(value: number | undefined) {
  if (value === undefined) return '';
  const date = new Date(value);
  const year = String(date.getFullYear()).padStart(4, '0');
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

export function dateRangeLabel({ from, to }: DateRange) {
  if (from === undefined && to === undefined) return '全部时间';
  const start = calendarDate(from);
  const end = calendarDate(to);
  if (start && start === end) return start;
  return `${start || '不限开始'} 至 ${end || '不限结束'}`;
}

function dateBound(value: string, end: boolean) {
  if (!/^\d{4,}-\d{2}-\d{2}$/.test(value)) return NaN;
  const [year, month, day] = value.split('-').map(Number) as [number, number, number];
  const start = new Date(year, month - 1, day).getTime();
  if (calendarDate(start) !== value) return NaN;
  // A clock change can move the first instant of a day past midnight.
  return end ? new Date(year, month - 1, day + 1).getTime() - 1 : start;
}

export function customDates(start: string, end: string): DateRange | null {
  const from = start ? dateBound(start, false) : undefined;
  const to = end ? dateBound(end, true) : undefined;
  if (
    (from !== undefined && (!Number.isFinite(from) || from < 0)) ||
    (to !== undefined && (!Number.isFinite(to) || to < 0)) ||
    (from !== undefined && to !== undefined && from > to)
  )
    return null;
  return { from, to };
}
