import type { ConversationActivity } from '../conversation-contracts';
import { calendarDate } from './dates';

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

export interface ActivityDay {
  date: string;
  day: number;
  weekday: number;
  hours: readonly number[];
  total: number;
}

export function activityCalendar(from: number, to: number, activity: ConversationActivity) {
  const byDate = new Map(activity.days.map(({ date, hours }) => [date, hours]));
  const months = new Map<string, ActivityDay[]>();
  const days: ActivityDay[] = [];
  const weekdays = Array.from({ length: 7 }, () => [...emptyHours]);
  let latestActive: ActivityDay | undefined;
  let maxHourly = 0;
  let total = 0;
  const last = civilDay(to);
  for (let at = civilDay(from); at <= last; at += DAY_MS) {
    const civil = new Date(at);
    const date = civil.toISOString().split('T')[0];
    const month = date.slice(0, -3);
    const day = civil.getUTCDate();
    const weekday = (civil.getUTCDay() + 6) % 7;
    const hours = byDate.get(date) ?? emptyHours;
    let daily = 0;
    hours.forEach((count, hour) => {
      weekdays[weekday][hour] += count;
      maxHourly = Math.max(maxHourly, count);
      daily += count;
    });
    const entry = { date, day, weekday, hours, total: daily };
    let monthDays = months.get(month);
    if (!monthDays) {
      monthDays = [];
      months.set(month, monthDays);
    }
    monthDays.push(entry);
    days.push(entry);
    if (daily > 0) latestActive = entry;
    total += daily;
  }
  return { months, days, weekdays, maxHourly, total, latestActive };
}

export function hasActivityCalendar(firstAt: number, lastAt: number, ownTurns: number) {
  return ownTurns > 5 || (ownTurns > 1 && calendarDate(firstAt) !== calendarDate(lastAt));
}
