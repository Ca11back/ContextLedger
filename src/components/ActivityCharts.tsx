import { useId } from 'react';
import {
  type ActivityDay,
  heatLevel,
  heatLevels,
  hourLabel,
  hours,
  weekdays,
} from '../client/activity';
import { count } from '../client/format';

export function localDayLabel(date: string) {
  const [, month, day] = date.split('-').map(Number);
  return `${month} 月 ${day} 日`;
}

function CalendarMonth({
  month,
  days,
  name,
  selectedDate,
  select,
  reselect,
}: {
  month: string;
  days: ActivityDay[];
  name: string;
  selectedDate: string;
  select: (date: string) => void;
  reselect?: boolean;
}) {
  const [year, monthNumber] = month.split('-').map(Number);
  const first = days[0];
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
                    <label className="activity-date" data-heat={heatLevel(day.total)}>
                      <input
                        type="radio"
                        className="sr-only"
                        name={name}
                        checked={day.date === selectedDate}
                        aria-label={`${day.date} · ${count(day.total)} 条请求`}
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
                        <small>{count(day.total)}</small>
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

export function WeekdayActivity({
  weekdaysByHour,
  total,
}: {
  weekdaysByHour: number[][];
  total: number;
}) {
  const caption = useId();
  return (
    <details className="activity-weekdays">
      <summary>按星期和小时查看</summary>
      {/* biome-ignore lint/a11y/noNoninteractiveTabindex: Let keyboard users scroll the heatmap. */}
      <section className="activity-weekday-scroll" tabIndex={0} aria-labelledby={caption}>
        <table className="activity-weekday-table">
          <caption id={caption}>本时段共 {count(total)} 条请求</caption>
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
                  <td key={hour} data-heat={heatLevel(row[hour])}>
                    {count(row[hour])}
                  </td>
                ))}
                <td>{count(row.reduce((sum, value) => sum + value, 0))}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>
    </details>
  );
}

export function ActivityMonths({
  months,
  selectedDate,
  select,
  reselect,
}: {
  months: Map<string, ActivityDay[]>;
  selectedDate: string;
  select: (date: string) => void;
  reselect?: boolean;
}) {
  const name = useId();
  return (
    <fieldset className="activity-months">
      <legend className="sr-only">按日选择请求日期，本地时间</legend>
      {[...months].map(([month, dates]) => (
        <CalendarMonth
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

export function ActivityLegend({ label }: { label: string }) {
  return (
    <div className="activity-legend small">
      <span className="muted">{label}</span>
      {heatLevels.map((level, index) => (
        <span key={level} data-heat={index}>
          {level}
        </span>
      ))}
    </div>
  );
}

export function ActivityHourBar({ value, maxHourly }: { value: number; maxHourly: number }) {
  return (
    <span className="activity-hour-bar" style={{ blockSize: `${(value / maxHourly) * 100}%` }}>
      <span>{count(value)}</span>
    </span>
  );
}
