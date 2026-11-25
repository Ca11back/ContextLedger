import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { type Ref, useId, useState } from 'react';
import {
  type ActivityDay,
  activityCalendar,
  activityWindow,
  hourLabel,
  hours,
} from '../client/activity';
import { calendarDate } from '../client/dates';
import { clock, count } from '../client/format';
import { conversationActivityQuery, conversationActivityTurnsQuery } from '../client/queries';
import { type AppSearch, openAt } from '../client/search';
import type { ConversationRow } from '../conversation-contracts';
import {
  ActivityHourBar,
  ActivityLegend,
  ActivityMonths,
  localDayLabel,
  WeekdayActivity,
} from './ActivityCharts';
import { ErrorState, Loading } from './Feedback';

type ActivityContext = {
  id: number;
  range: { from: number; to: number; zone: string };
  search: AppSearch;
};

function HourTurns({
  context: { id, range, search },
  day,
  hour,
}: {
  context: ActivityContext;
  day: ActivityDay;
  hour: number;
}) {
  const query = useInfiniteQuery(conversationActivityTurnsQuery(id, range, day.date, hour));
  return (
    <div className="activity-turns">
      <h3>
        {hourLabel(hour)}:00–{hourLabel(hour + 1)}:00 · {count(day.hours[hour])} 轮
      </h3>
      {query.isPending ? (
        <Loading label="正在载入这个小时的轮次…" />
      ) : query.isError && !query.data ? (
        <ErrorState error={query.error} retry={() => void query.refetch()} />
      ) : query.data?.pages[0].turns.length ? (
        <ul>
          {query.data.pages
            .flatMap((page) => page.turns)
            .map(({ receivedAt, turnIndex }) => (
              <li key={turnIndex}>
                <Link
                  to="/"
                  search={openAt(search, id, turnIndex)}
                  resetScroll={false}
                  activeOptions={{ exact: true }}
                  className="link"
                  onClick={(event) => {
                    if (
                      search.t === turnIndex &&
                      event.button === 0 &&
                      !event.altKey &&
                      !event.ctrlKey &&
                      !event.metaKey &&
                      !event.shiftKey
                    ) {
                      event.currentTarget
                        .closest('.reader')
                        ?.querySelector('.turn.anchored')
                        ?.scrollIntoView({ block: 'start' });
                    }
                  }}
                >
                  <time className="mono" dateTime={new Date(receivedAt).toISOString()}>
                    {clock(receivedAt)}
                  </time>
                  <span>第 {turnIndex} 轮</span>
                </Link>
              </li>
            ))}
        </ul>
      ) : (
        <p className="muted small">这个小时没有保留的轮次。</p>
      )}
      {query.hasNextPage ? (
        <button
          type="button"
          className="link small"
          disabled={query.isFetchingNextPage}
          onClick={() => void query.fetchNextPage()}
        >
          {query.isFetchingNextPage
            ? '正在载入…'
            : query.isFetchNextPageError
              ? '重试载入更多轮次'
              : '载入更多轮次'}
        </button>
      ) : null}
    </div>
  );
}

function HourlyActivity({
  day,
  maxHourly,
  context,
}: {
  day: ActivityDay;
  maxHourly: number;
  context: ActivityContext;
}) {
  const name = useId();
  const [hour, setHour] = useState<number>();
  return (
    <div className="activity-day-detail">
      <h2 aria-live="polite">
        {localDayLabel(day.date)} · {count(day.total)} 轮
      </h2>
      <fieldset className="activity-hours">
        <legend className="sr-only">按小时选择轮次，本地时间</legend>
        {hours.map((index) => {
          const value = day.hours[index];
          return value ? (
            <label key={index} className="activity-hour">
              <input
                type="radio"
                className="sr-only"
                name={name}
                aria-label={`${hourLabel(index)}:00 · ${count(value)} 轮`}
                checked={index === hour}
                onChange={() => setHour(index)}
              />
              <span className="activity-hour-plot" aria-hidden="true">
                <ActivityHourBar value={value} maxHourly={maxHourly} />
              </span>
              <span className="activity-hour-tick" aria-hidden="true">
                {hourLabel(index)}
              </span>
            </label>
          ) : (
            <span key={index} className="activity-hour" aria-hidden="true">
              <span className="activity-hour-plot" />
              <span className="activity-hour-tick">{index % 3 === 0 ? hourLabel(index) : ''}</span>
            </span>
          );
        })}
      </fieldset>
      {hour !== undefined ? (
        <HourTurns context={context} day={day} hour={hour} />
      ) : (
        <p className="muted small">
          {day.total ? '选择有活动的小时查看轮次。' : '这天没有收录轮次。'}
        </p>
      )}
    </div>
  );
}

function ActivityRange({ context }: { context: ActivityContext }) {
  const [date, select] = useState<string>();
  const { id, range } = context;
  const query = useQuery(conversationActivityQuery(id, range));
  if (query.isPending) return <Loading label="正在载入会话活动…" />;
  if (query.isError && !query.data)
    return <ErrorState error={query.error} retry={() => void query.refetch()} />;
  if (!query.data) return null;
  const {
    months,
    days,
    weekdays: weekdaysByHour,
    maxHourly,
    total,
    latestActive,
  } = activityCalendar(range.from, range.to, query.data);
  const selected = days.find((day) => day.date === date) ?? latestActive ?? days.at(-1);
  if (!selected) return null;
  return (
    <>
      <ActivityMonths months={months} selectedDate={selected.date} select={select} unit="轮" />
      <ActivityLegend label="每日轮次" />
      <HourlyActivity key={selected.date} day={selected} maxHourly={maxHourly} context={context} />
      <WeekdayActivity weekdaysByHour={weekdaysByHour} total={total} unit="轮" />
    </>
  );
}

export function ConversationActivity({
  conversation: { id, firstAt, lastAt },
  search,
  activityRef,
}: {
  conversation: ConversationRow;
  search: AppSearch;
  activityRef?: Ref<HTMLDetailsElement>;
}) {
  const [open, setOpen] = useState(false);
  const [page, setPage] = useState(0);
  const { from, to, page: current, lastPage } = activityWindow(firstAt, lastAt, page);
  const rangeLabel =
    from === to || calendarDate(from) === calendarDate(to)
      ? calendarDate(from)
      : `${calendarDate(from)} – ${calendarDate(to)}`;
  return (
    <details
      className="conversation-activity"
      ref={activityRef}
      onToggle={(event) => {
        if (event.target === event.currentTarget) setOpen(event.currentTarget.open);
      }}
    >
      <summary>会话活动</summary>
      {open ? (
        <div className="activity-content">
          <div className="activity-toolbar">
            <p className="activity-range small muted" aria-live="polite">
              {rangeLabel} · 本地时间
            </p>
            {lastPage ? (
              <div className="activity-pages">
                <button
                  type="button"
                  className="ghost small"
                  disabled={current >= lastPage}
                  onClick={() => setPage(current + 1)}
                >
                  较早
                </button>
                <button
                  type="button"
                  className="ghost small"
                  disabled={current === 0}
                  onClick={() => setPage(current - 1)}
                >
                  较新
                </button>
              </div>
            ) : null}
          </div>
          <ActivityRange
            key={current}
            context={{
              id,
              search,
              range: { from, to, zone: Intl.DateTimeFormat().resolvedOptions().timeZone },
            }}
          />
        </div>
      ) : null}
    </details>
  );
}
