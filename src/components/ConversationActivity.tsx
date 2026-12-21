import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useId, useState } from 'react';
import {
  type ActivityDay,
  activityCalendar,
  activityWindow,
  hourLabel,
  hours,
  metricLabel,
} from '../client/activity';
import { calendarDate } from '../client/dates';
import { clock, count } from '../client/format';
import { conversationActivityQuery, conversationActivityTurnsQuery } from '../client/queries';
import { type AppSearch, openAt } from '../client/search';
import type { ActivityMetric, ConversationRow } from '../conversation-contracts';
import {
  ActivityHourBar,
  ActivityLegend,
  ActivityMonths,
  localDayLabel,
  MetricSelector,
  WeekdayActivity,
} from './ActivityCharts';
import { ErrorState, Loading } from './Feedback';
import { RequestModel } from './RequestModel';

type ActivityContext = {
  id: number;
  range: { from: number; to: number; zone: string };
  search: AppSearch;
  selectTurn: (turn: number) => void;
};

function HourTurns({
  context: { id, range, search, selectTurn },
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
        {hourLabel(hour)}:00–{hourLabel(hour + 1)}:00 · {count(day.hours[hour]!.requests)} 条请求
      </h3>
      {query.isPending ? (
        <Loading label="正在载入这个小时的请求…" />
      ) : query.isError && !query.data ? (
        <ErrorState error={query.error} retry={() => void query.refetch()} />
      ) : query.data?.pages[0]?.turns.length ? (
        <ul>
          {query.data.pages
            .flatMap((page) => page.turns)
            .map(
              ({
                receivedAt,
                auditAt = receivedAt,
                timeSource,
                turnIndex,
                searchRecordId,
                model,
                thinking,
              }) => (
                <li key={searchRecordId ? 'search-' + searchRecordId : turnIndex}>
                  <Link
                    to="/"
                    search={
                      searchRecordId
                        ? { tab: 'requests', r: searchRecordId }
                        : openAt(search, id, turnIndex)
                    }
                    resetScroll={false}
                    activeOptions={{ exact: true }}
                    className="link"
                    onClick={(event) => {
                      if (
                        !event.defaultPrevented &&
                        event.button === 0 &&
                        !event.altKey &&
                        !event.ctrlKey &&
                        !event.metaKey &&
                        !event.shiftKey
                      )
                        if (!searchRecordId) selectTurn(turnIndex);
                    }}
                  >
                    <time className="mono" dateTime={new Date(auditAt).toISOString()}>
                      {clock(auditAt)}
                      {timeSource === 'received' ? ' · 收录' : ''}
                    </time>
                    <span>{searchRecordId ? '联网搜索' : '请求步骤 ' + turnIndex}</span>
                    <RequestModel model={model} thinking={thinking} />
                  </Link>
                </li>
              ),
            )}
        </ul>
      ) : (
        <p className="muted small">这个小时没有保留的请求。</p>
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
              ? '重试载入更多请求'
              : '载入更多请求'}
        </button>
      ) : null}
    </div>
  );
}

function HourlyActivity({
  metric,
  day,
  maxHourly,
  context,
}: {
  day: ActivityDay;
  maxHourly: number;
  metric: ActivityMetric;
  context: ActivityContext;
}) {
  const name = useId();
  const [hour, setHour] = useState<number>();
  return (
    <div className="activity-day-detail">
      <h2 aria-live="polite">
        {localDayLabel(day.date)} · {metricLabel(metric, day.total)}
      </h2>
      <fieldset className="activity-hours">
        <legend className="sr-only">按小时选择请求，本地时间</legend>
        {hours.map((index) => {
          const value = day.hours[index]!;
          return value.requests ? (
            <label key={index} className="activity-hour" title={metricLabel(metric, value)}>
              <input
                type="radio"
                className="sr-only"
                name={name}
                aria-label={`${hourLabel(index)}:00 · ${metricLabel(metric, value)}`}
                checked={index === hour}
                onChange={() => setHour(index)}
              />
              <span className="activity-hour-plot" aria-hidden="true">
                <ActivityHourBar bucket={value} metric={metric} maxHourly={maxHourly} />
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
          {day.total.requests ? '选择有活动的小时查看请求。' : '这天没有收录请求。'}
        </p>
      )}
    </div>
  );
}

function ActivityRange({ context, metric }: { context: ActivityContext; metric: ActivityMetric }) {
  const [date, select] = useState<string>();
  const { id, range } = context;
  const query = useQuery(conversationActivityQuery(id, range, metric));
  if (query.isPending) return <Loading label="正在载入会话活动…" />;
  if (query.isError && !query.data)
    return <ErrorState error={query.error} retry={() => void query.refetch()} />;
  if (!query.data) return null;
  const calendar = activityCalendar(range.from, range.to, query.data, metric);
  const { days, latestActive, maxHourly } = calendar;
  const selected = days.find((day) => day.date === date) ?? latestActive ?? days.at(-1);
  if (!selected) return null;
  return (
    <>
      <ActivityMonths calendar={calendar} selectedDate={selected.date} select={select} />
      <ActivityLegend calendar={calendar} />
      <HourlyActivity
        metric={metric}
        key={selected.date}
        day={selected}
        maxHourly={maxHourly}
        context={context}
      />
      <WeekdayActivity calendar={calendar} />
    </>
  );
}

export default function ConversationActivity({
  conversation: { id, firstAt, lastAt },
  search,
  selectTurn,
}: {
  conversation: ConversationRow;
  search: AppSearch;
  selectTurn: (turn: number) => void;
}) {
  const [metric, setMetric] = useState<ActivityMetric>('requests');
  const [page, setPage] = useState(0);
  const { from, to, page: current, lastPage } = activityWindow(firstAt, lastAt, page);
  const rangeLabel =
    from === to || calendarDate(from) === calendarDate(to)
      ? calendarDate(from)
      : `${calendarDate(from)} – ${calendarDate(to)}`;
  return (
    <div className="activity-content" data-metric={metric}>
      <div className="activity-toolbar">
        <p className="activity-range small muted" aria-live="polite">
          {rangeLabel} · 本地时间 · 仅统计已收录请求，优先按请求开始时间
        </p>
        <MetricSelector metric={metric} change={setMetric} />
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
        metric={metric}
        key={current}
        context={{
          id,
          search,
          selectTurn,
          range: { from, to, zone: Intl.DateTimeFormat().resolvedOptions().timeZone },
        }}
      />
    </div>
  );
}
