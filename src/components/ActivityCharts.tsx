import { useId } from 'react';
import {
  type ActivityDay,
  type Bucket,
  type Calendar,
  combine,
  heatLevels,
  hourLabel,
  hours,
  intensity,
  metricLabel,
  metricNames,
  metricShort,
  weekdays,
} from '../client/activity';
import type { ActivityMetric } from '../conversation-contracts';

export function MetricSelector({
  metric,
  change,
}: {
  metric: ActivityMetric;
  change: (value: ActivityMetric) => void;
}) {
  const isCost = metric === 'usd' || metric === 'quota';
  return (
    <div className="metric-switch">
      <fieldset aria-label="热力图指标">
        {(['requests', 'tokens', 'usd'] as const).map((key) => (
          <button
            type="button"
            key={key}
            aria-pressed={key === 'usd' ? isCost : key === metric}
            onClick={() => change(key === 'usd' && isCost ? metric : key)}
          >
            {key === 'usd' ? '费用' : metricNames[key]}
          </button>
        ))}
      </fieldset>
      {isCost && (
        <select
          aria-label="费用单位"
          value={metric}
          onChange={(e) => change(e.target.value === 'quota' ? 'quota' : 'usd')}
        >
          <option value="usd">USD</option>
          <option value="quota">quota</option>
        </select>
      )}
    </div>
  );
}

export function localDayLabel(date: string) {
  const [, month, day] = date.split('-').map(Number);
  return `${month} 月 ${day} 日`;
}

function CalendarMonth({
  calendar,
  month,
  days,
  name,
  selectedDate,
  select,
  reselect,
}: {
  calendar: Calendar;
  month: string;
  days: ActivityDay[];
  name: string;
  selectedDate: string;
  select: (date: string) => void;
  reselect?: boolean;
}) {
  const [year, monthNumber] = month.split('-').map(Number);
  const first = days[0]!;
  const slots = first.weekday + days.length;
  const weeks = Array.from({ length: Math.ceil(slots / 7) }, (_, week) => week * 7);
  return (
    <table className="activity-month">
      <caption>
        {year} 年 {monthNumber} 月
      </caption>
      <thead>
        <tr>
          {weekdays.map((day) => (
            <th key={day} scope="col">
              <span className="sr-only">周</span>
              {day}
            </th>
          ))}
        </tr>
      </thead>
      <tbody>
        {weeks.map((week) => (
          <tr key={week}>
            {weekdays.map((weekday, column) => {
              const day = days[week + column - first.weekday];
              return (
                <td key={weekday}>
                  {day ? (
                    <label
                      className="activity-date"
                      title={day.date + ' · ' + metricLabel(calendar.metric, day.total)}
                      data-heat={intensity(calendar.metric, day.total, calendar.maxDaily)}
                    >
                      <input
                        type="radio"
                        className="sr-only"
                        name={name}
                        checked={day.date === selectedDate}
                        aria-label={`${day.date} · ${metricLabel(calendar.metric, day.total)}`}
                        onClick={
                          reselect && day.date === selectedDate ? () => select(day.date) : undefined
                        }
                        onKeyDown={
                          reselect && day.date === selectedDate
                            ? (event) => {
                                // Space doesn't activate an already-checked native radio.
                                if (event.key !== ' ') return;
                                event.preventDefault();
                                if (!event.repeat) select(day.date);
                              }
                            : undefined
                        }
                        onChange={() => select(day.date)}
                      />
                      <span className="activity-date-tile" aria-hidden="true">
                        <b>{day.day}</b>
                        <small>{metricShort(calendar.metric, day.total)}</small>
                      </span>
                    </label>
                  ) : null}
                </td>
              );
            })}
          </tr>
        ))}
      </tbody>
    </table>
  );
}

export function WeekdayActivity({ calendar }: { calendar: Calendar }) {
  const { weekdays: weekdaysByHour, total, metric, maxWeekday } = calendar;
  const caption = useId();
  return (
    <details className="activity-weekdays">
      <summary>按星期和小时查看</summary>
      {/* biome-ignore lint/a11y/noNoninteractiveTabindex: Let keyboard users scroll the heatmap. */}
      <section className="activity-weekday-scroll" tabIndex={0} aria-labelledby={caption}>
        <table className="activity-weekday-table">
          <caption id={caption}>本时段共 {metricLabel(metric, total)}</caption>
          <thead>
            <tr>
              <th scope="col">星期</th>
              {hours.map((hour) => (
                <th key={hour} scope="col" aria-label={`${hourLabel(hour)} 时`}>
                  {hourLabel(hour)}
                </th>
              ))}
              <th scope="col">合计</th>
            </tr>
          </thead>
          <tbody>
            {weekdaysByHour.map((row, day) => (
              <tr key={weekdays[day]}>
                <th scope="row">周{weekdays[day]}</th>
                {hours.map((hour) => (
                  <td
                    key={hour}
                    title={metricLabel(metric, row[hour]!)}
                    data-heat={intensity(metric, row[hour]!, maxWeekday)}
                  >
                    {metricShort(metric, row[hour]!)}
                  </td>
                ))}
                <td title={metricLabel(metric, combine(row))}>
                  {metricShort(metric, combine(row))}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>
    </details>
  );
}

export function ActivityMonths({
  calendar,
  selectedDate,
  select,
  reselect,
}: {
  calendar: Calendar;
  selectedDate: string;
  select: (date: string) => void;
  reselect?: boolean;
}) {
  const name = useId();
  return (
    <fieldset className="activity-months">
      <legend className="sr-only">按日选择请求日期，本地时间</legend>
      {[...calendar.months].map(([month, dates]) => (
        <CalendarMonth
          calendar={calendar}
          key={month}
          month={month}
          days={dates}
          name={name}
          selectedDate={selectedDate}
          select={select}
          reselect={reselect}
        />
      ))}
    </fieldset>
  );
}

export function ActivityLegend({ calendar }: { calendar: Calendar }) {
  return (
    <div className="activity-legend small">
      <span className="muted">每日{metricNames[calendar.metric]}</span>
      {(calendar.metric === 'requests' ? heatLevels : ['0', '低', '', '', '高']).map(
        (level, index) => (
          <span key={heatLevels[index]} data-heat={index}>
            {level || ' '}
          </span>
        ),
      )}
      {calendar.metric !== 'requests' && (
        <span className="muted">各图按峰值着色 · ≥ 已知合计 · — 未知</span>
      )}
      {calendar.total.fallback > 0 && (
        <span className="muted">{calendar.total.fallback} 条按收录时间</span>
      )}
    </div>
  );
}

export function ActivityHourBar({
  bucket,
  metric,
  maxHourly,
}: {
  bucket: Bucket;
  metric: ActivityMetric;
  maxHourly: number;
}) {
  const label = metricShort(metric, bucket);
  const height = maxHourly ? Math.abs(bucket.value ?? 0) / maxHourly : 0;
  return (
    <span className="activity-hour-bar" style={{ blockSize: height * 100 + '%' }}>
      <span data-long={label.length > 5 || undefined}>{label}</span>
    </span>
  );
}
