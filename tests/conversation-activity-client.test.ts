import { expect, test } from 'bun:test';
import { activityCalendar, activityWindow } from '../src/client/activity';

test('activity windows cover consecutive local months without overlapping', () => {
  const first = new Date(2026, 7, 19, 12).getTime();
  const last = new Date(2027, 0, 9, 17).getTime();
  const latest = activityWindow(first, last, 0);
  const older = activityWindow(first, last, 1);
  const november = new Date(2026, 10, 1).getTime();
  expect(latest).toEqual({ from: november, to: last, page: 0, lastPage: 1 });
  expect(older).toEqual({ from: first, to: november - 1, page: 1, lastPage: 1 });
  expect(activityWindow(first, last, 2)).toEqual(older);
});

test('calendar preserves zero dates and shares data between daily and weekday views', () => {
  const sample = Array.from({ length: 24 }, () => 0);
  sample[9] = 5;
  sample[10] = 8;
  sample[20] = 4;
  const another = Array.from({ length: 24 }, () => 0);
  another[9] = 2;
  const activity = activityCalendar(
    new Date(2026, 9, 12, 9).getTime(),
    new Date(2026, 9, 20, 17).getTime(),
    {
      days: [
        { date: '2026-10-12', hours: sample },
        { date: '2026-10-19', hours: another },
      ],
    },
  );
  expect(activity.days.map((day) => day.total.requests)).toEqual([17, 0, 0, 0, 0, 0, 0, 2, 0]);
  expect(activity.days[0]!.hours.map((b) => b.requests)).toEqual(sample);
  expect(activity.maxHourly).toBe(8);
  expect(activity.weekdays[0]!.map((b) => b.value).filter(Boolean)).toEqual([7, 8, 4]);
  expect(activity.weekdays.flat().reduce((sum, count) => sum + count.requests, 0)).toBe(
    activity.total.requests,
  );
  expect(activity.latestActive?.date).toBe('2026-10-19');
});

test('metric buckets preserve missing, fallback, zero, and drilldown counts independently', () => {
  const series = <T>(value: T) => Array.from({ length: 24 }, (_, i) => (i === 8 ? value : 0));
  const calendar = activityCalendar(
    new Date(2026, 9, 1).getTime(),
    new Date(2026, 9, 15).getTime(),
    {
      days: [
        {
          date: '2026-10-01',
          hours: series(2),
          metricHours: series(0),
          missingHours: series(1),
          fallbackHours: series(1),
        },
        {
          date: '2026-10-08',
          hours: series(1),
          metricHours: series(null),
          missingHours: series(1),
        },
      ],
    },
    'usd',
  );
  expect(calendar.weekdays[3]![8]).toEqual({ requests: 3, value: 0, missing: 2, fallback: 1 });
  expect(calendar.latestActive?.date).toBe('2026-10-08');
  expect(calendar.latestActive?.total.value).toBeNull();
});
