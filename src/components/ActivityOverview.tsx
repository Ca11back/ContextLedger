import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { useId, useRef, useState } from 'react';
import type {
  ActivityOverviewSort,
  ActivityOverviewKey as Key,
  ActivityOverviewUser as User,
} from '../activity-overview-contracts';
import { type ActivityDay, activityCalendar, hourLabel, hours } from '../client/activity';
import { overviewDates, overviewMaxDays } from '../client/activity-overview';
import { calendarDate, recentDays } from '../client/dates';
import { count } from '../client/format';
import {
  type ActivityRange,
  activityOverviewHeatmapQuery,
  activityOverviewKeysQuery,
  activityOverviewUsersQuery,
} from '../client/queries';
import {
  ActivityHourBar,
  ActivityLegend,
  ActivityMonths,
  localDayLabel,
  WeekdayActivity,
} from './ActivityCharts';
import { ActivityConversationRanking } from './ActivityConversationRanking';
import { ErrorState, Loading } from './Feedback';

type DateBounds = Pick<ActivityRange, 'from' | 'to'>;

const userValue = ({ source, userId }: User) => JSON.stringify([source, userId]);
const keyValue = ({ tokenId }: Key) => JSON.stringify(tokenId);

function userLabel({ label, source, userId }: User) {
  const name = label || (userId === null ? '未知用户' : '未命名用户');
  return `${name} · ${source} · ${userId === null ? '无用户 ID' : `ID ${userId}`}`;
}

function keyLabel({ label, tokenId }: Key) {
  const name = label || (tokenId === null ? '未知 Key' : '未命名 Key');
  return `${name} · ${tokenId === null ? '无 Key ID' : `ID ${tokenId}`}`;
}

function keepSelected<T>(items: T[], selected: T | undefined, value: (item: T) => string) {
  if (selected === undefined || items.some((item) => value(item) === value(selected))) return items;
  return [selected, ...items];
}

function MoreButton({
  subject,
  query,
}: {
  subject: string;
  query: {
    hasNextPage: boolean;
    isFetching: boolean;
    isFetchingNextPage: boolean;
    isFetchNextPageError: boolean;
    fetchNextPage: () => Promise<unknown>;
  };
}) {
  if (!query.hasNextPage) return null;
  return (
    <button
      className="link small"
      type="button"
      disabled={query.isFetching}
      onClick={() => void query.fetchNextPage()}
    >
      {query.isFetchingNextPage
        ? '正在载入…'
        : `${query.isFetchNextPageError ? '重试载入更多' : '载入更多'}${subject}`}
    </button>
  );
}

function DateFilter({
  bounds,
  apply,
}: {
  bounds: DateBounds;
  apply: (bounds: DateBounds) => void;
}) {
  const helpId = useId();
  const endInput = useRef<HTMLInputElement>(null);
  const [start, setStart] = useState(() => calendarDate(bounds.from));
  const [end, setEnd] = useState(() => calendarDate(bounds.to));
  const [error, setError] = useState(false);
  return (
    <form
      className="overview-dates"
      action="/activity"
      method="get"
      aria-label="活动日期范围"
      onSubmit={(event) => {
        event.preventDefault();
        const next = overviewDates(start, end);
        setError(next === null);
        if (next) apply(next);
        else endInput.current?.focus();
      }}
    >
      <label>
        <span>开始日期</span>
        <input
          name="start"
          type="date"
          required
          value={start}
          onChange={(event) => {
            setStart(event.currentTarget.value);
            setError(false);
          }}
        />
      </label>
      <label>
        <span>结束日期</span>
        <input
          ref={endInput}
          name="end"
          type="date"
          required
          min={start || undefined}
          value={end}
          aria-invalid={error || undefined}
          aria-describedby={helpId}
          onChange={(event) => {
            setEnd(event.currentTarget.value);
            setError(false);
          }}
        />
      </label>
      <button className="ghost" type="submit">
        应用日期
      </button>
      <p
        id={helpId}
        className={error ? 'overview-date-error small danger' : 'sr-only'}
        role={error ? 'alert' : undefined}
      >
        {error ? '请选择有效的日期范围，最多 ' : '日期范围最多 '}
        {overviewMaxDays} 天。
      </p>
    </form>
  );
}

function HourlyRequests({ day, maxHourly }: { day: ActivityDay; maxHourly: number }) {
  const caption = useId();
  return (
    <div className="activity-day-detail">
      <h3 aria-live="polite">
        {localDayLabel(day.date)} · {count(day.total)} 条请求
      </h3>
      {/* biome-ignore lint/a11y/noNoninteractiveTabindex: Let keyboard users scroll all 24 hours if needed. */}
      <section className="overview-hours-scroll" tabIndex={0} aria-labelledby={caption}>
        <table className="overview-hours">
          <caption id={caption} className="sr-only">
            按小时统计请求数量，本地时间
          </caption>
          <thead>
            <tr>
              {hours.map((hour) => (
                <th
                  className="activity-hour-tick"
                  key={hour}
                  scope="col"
                  aria-label={`${hourLabel(hour)} 时`}
                >
                  {hourLabel(hour)}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            <tr>
              {hours.map((hour) => {
                const value = day.hours[hour];
                return (
                  <td key={hour}>
                    <span className="activity-hour-plot">
                      {value ? (
                        <ActivityHourBar value={value} maxHourly={maxHourly} />
                      ) : (
                        <span className="overview-hour-zero">0</span>
                      )}
                    </span>
                  </td>
                );
              })}
            </tr>
          </tbody>
        </table>
      </section>
    </div>
  );
}

function ScopedActivity({
  range,
  user,
  selectedKey,
  sort,
  setSort,
}: {
  range: ActivityRange;
  user: User;
  selectedKey: Key | undefined;
  sort: ActivityOverviewSort;
  setSort: (sort: ActivityOverviewSort) => void;
}) {
  const [date, selectDate] = useState<string>();
  const [rankByDay, setRankByDay] = useState(false);
  const scope = { source: user.source, userId: user.userId, tokenId: selectedKey?.tokenId };
  const query = useQuery(activityOverviewHeatmapQuery(range, scope));
  const calendar = query.data && activityCalendar(range.from, range.to, query.data);
  const selected =
    calendar &&
    (calendar.days.find((day) => day.date === date) ??
      calendar.latestActive ??
      calendar.days.at(-1));
  return (
    <>
      <section className="overview-card overview-activity">
        <div className="overview-card-heading">
          <h2>请求活动日历</h2>
          {calendar ? <strong>{count(calendar.total)} 条请求</strong> : null}
        </div>
        <p className="overview-scope muted small">
          {userLabel(user)} / {selectedKey ? keyLabel(selectedKey) : '全部 Key'}
        </p>
        {query.isPending ? <Loading label="正在统计请求…" /> : null}
        {query.isError && !calendar ? (
          <ErrorState error={query.error} retry={() => void query.refetch()} />
        ) : null}
        {calendar && selected ? (
          <>
            <ActivityMonths
              months={calendar.months}
              selectedDate={selected.date}
              reselect
              select={(day) => {
                selectDate(day);
                setRankByDay(true);
              }}
            />
            <div className="overview-heatmap-footer">
              <p className="muted small">
                {calendar.total
                  ? '选择日期查看当天的每小时请求量和会话排行。'
                  : '这个时间范围内没有保留的请求。'}
              </p>
              <ActivityLegend label="每日请求数" />
            </div>
            <HourlyRequests day={selected} maxHourly={calendar.maxHourly} />
            <WeekdayActivity weekdaysByHour={calendar.weekdays} total={calendar.total} />
          </>
        ) : null}
      </section>
      <ActivityConversationRanking
        range={range}
        date={rankByDay ? date : undefined}
        scope={scope}
        sort={sort}
        setSort={setSort}
        clearDate={() => setRankByDay(false)}
      />
    </>
  );
}

export function ActivityOverview() {
  const [range, setRange] = useState<ActivityRange>(() => ({
    ...recentDays(30),
    zone: Intl.DateTimeFormat().resolvedOptions().timeZone,
  }));
  const [chosenUser, setUser] = useState<User>();
  const [chosenKey, setKey] = useState<Key>();
  const [sort, setSort] = useState<ActivityOverviewSort>('recent');
  const usersQuery = useInfiniteQuery(activityOverviewUsersQuery(range));
  const users = keepSelected(
    usersQuery.data?.pages.flatMap((page) => page.items) ?? [],
    chosenUser,
    userValue,
  );
  const user = chosenUser
    ? users.find((item) => userValue(item) === userValue(chosenUser))
    : users[0];
  const keysQuery = useInfiniteQuery(activityOverviewKeysQuery(range, user));
  const keys = keepSelected(
    keysQuery.data?.pages.flatMap((page) => page.items) ?? [],
    chosenKey,
    keyValue,
  );
  const key = chosenKey ? keys.find((item) => keyValue(item) === keyValue(chosenKey)) : undefined;
  return (
    <main className="activity-overview">
      <header className="overview-title">
        <h1>活动总览</h1>
        <p className="muted small">
          {calendarDate(range.from)} 至 {calendarDate(range.to)} · 本地时间 ({range.zone})
        </p>
      </header>
      <section className="overview-card overview-filters" aria-label="活动筛选">
        <div className="overview-picker">
          <label>
            <span>用户</span>
            <select
              name="user"
              value={user ? userValue(user) : ''}
              title={user ? userLabel(user) : undefined}
              disabled={!users.length}
              onChange={(event) => {
                const value = event.currentTarget.value;
                setUser(users.find((item) => userValue(item) === value));
                setKey(undefined);
              }}
            >
              {users.length ? (
                users.map((item) => (
                  <option key={userValue(item)} value={userValue(item)}>
                    {userLabel(item)}
                  </option>
                ))
              ) : (
                <option value="">{usersQuery.isPending ? '正在载入…' : '没有用户'}</option>
              )}
            </select>
          </label>
          <MoreButton query={usersQuery} subject="用户" />
        </div>
        <div className="overview-picker">
          <label>
            <span>Key</span>
            <select
              name="key"
              value={key ? keyValue(key) : ''}
              title={key ? keyLabel(key) : '全部 Key'}
              disabled={!user || !keys.length}
              onChange={(event) => {
                const value = event.currentTarget.value;
                setKey(keys.find((item) => keyValue(item) === value));
              }}
            >
              <option value="">全部 Key</option>
              {keys.map((item) => (
                <option key={keyValue(item)} value={keyValue(item)}>
                  {keyLabel(item)}
                </option>
              ))}
            </select>
          </label>
          <MoreButton query={keysQuery} subject="Key" />
          {user && keysQuery.isError && !keysQuery.data ? (
            <button type="button" className="link small" onClick={() => void keysQuery.refetch()}>
              重试载入 Key
            </button>
          ) : null}
        </div>
        <DateFilter
          bounds={range}
          apply={(bounds) => {
            setUser(user);
            setRange({ ...bounds, zone: range.zone });
          }}
        />
      </section>
      {usersQuery.isPending && !user ? <Loading label="正在载入用户…" /> : null}
      {usersQuery.isError && !usersQuery.data ? (
        <ErrorState error={usersQuery.error} retry={() => void usersQuery.refetch()} />
      ) : null}
      {user ? (
        <ScopedActivity
          key={JSON.stringify([range.from, range.to, userValue(user), key && keyValue(key)])}
          range={range}
          user={user}
          selectedKey={key}
          sort={sort}
          setSort={setSort}
        />
      ) : usersQuery.isSuccess ? (
        <section className="overview-card muted">这个时间范围内没有保留的用户请求。</section>
      ) : null}
    </main>
  );
}
