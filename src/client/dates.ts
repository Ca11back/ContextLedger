type DateRange = { from?: number; to?: number };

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
