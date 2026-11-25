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
  expect(activity.days.map((day) => day.total)).toEqual([17, 0, 0, 0, 0, 0, 0, 2, 0]);
  expect(activity.days[0].hours).toEqual(sample);
  expect(activity.maxHourly).toBe(8);
  expect(activity.weekdays[0].filter(Boolean)).toEqual([7, 8, 4]);
  expect(activity.weekdays.flat().reduce((sum, count) => sum + count, 0)).toBe(activity.total);
  expect(activity.latestActive?.date).toBe('2026-10-19');
});
