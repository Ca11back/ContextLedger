import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { useId, useState } from 'react';
import type {
  ActivityOverviewSort,
  ActivityOverviewKey as Key,
  ActivityOverviewUser as User,
} from '../activity-overview-contracts';
import type { ArchivedCost } from '../archived-cost-contracts';
import { type ActivityDay, activityCalendar, hourLabel, hours } from '../client/activity';
import { overviewDates, overviewDayRange, overviewMaxDays } from '../client/activity-overview';
import { dateRangeLabel, recentDays } from '../client/dates';
import { archivedCostLabel, count } from '../client/format';
import {
  type ActivityRange,
  activityOverviewConversationsQuery,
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
import { DateRangePicker } from './DateRangePicker';
import { ErrorState, Loading } from './Feedback';
import { GatewayAuditPanel } from './GatewayAuditPanel';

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

function keyOptionLabel(item: Key, empty: boolean) {
  return `${keyLabel(item)} · ${empty ? '无记录' : archivedCostLabel(item.cost)}`;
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

function HourlyRequests({ day, maxHourly }: { day: ActivityDay; maxHourly: number }) {
  const caption = useId();
  return (
    <div className="activity-day-detail">
      <h3 aria-live="polite">
        {localDayLabel(day.date)} · {count(day.total)} 条请求
      </h3>
      {/* biome-ignore lint/a11y/noNoninteractiveTabindex: Let keyboard users scroll all 24 hours if needed. */}
      <section className="overview-hours-scroll" tabIndex={0} aria-labelledby={caption}>
        <table
          className="overview-hours"
          style={
            maxHourly >= 100
              ? { minInlineSize: `calc(24 * (${count(maxHourly).length}ch + 3px))` }
              : undefined
          }
        >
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

function ActivityCost({
  cost,
  date,
  pending,
  empty,
}: {
  cost?: ArchivedCost;
  date?: string;
  pending?: boolean;
  empty?: boolean;
}) {
  const label = cost ? archivedCostLabel(cost) : empty ? '无记录' : '费用暂不可用';
  return (
    <section className="overview-card overview-cost">
      <div className="overview-card-heading">
        <h2>已归档费用</h2>
        <span className="muted small">{date ?? '整个时段'} · ContextLedger 收录时间</span>
      </div>
      {pending ? (
        <Loading label="正在统计费用…" />
      ) : (
        <p className="cost" aria-live="polite">
          <b>{label}</b>
          {cost && cost.requestCount > 0 ? ` · ${count(cost.requestCount)} 条请求` : null}
        </p>
      )}
      <p className="muted small">金额是归档中的网关计费。退款和异步任务后续结算以网关日志为准。</p>
    </section>
  );
}

function ScopedActivity({
  range,
  user,
  selectedKey,
  costDate,
  setCostDate,
  rankingRange,
  sort,
  setSort,
}: {
  range: ActivityRange;
  user: User;
  selectedKey: Key | undefined;
  costDate: string | undefined;
  setCostDate: (date: string | undefined) => void;
  rankingRange: ActivityRange;
  sort: ActivityOverviewSort;
  setSort: (sort: ActivityOverviewSort) => void;
}) {
  const [previewDate, selectPreviewDate] = useState<string>();
  const scope = { source: user.source, userId: user.userId, tokenId: selectedKey?.tokenId };
  const query = useQuery(activityOverviewHeatmapQuery(range, scope));
  const ranking = useQuery(activityOverviewConversationsQuery(rankingRange, scope, sort));
  const calendar = query.data && activityCalendar(range.from, range.to, query.data);
  const selected =
    calendar &&
    (calendar.days.find((day) => day.date === (costDate ?? previewDate)) ??
      calendar.latestActive ??
      calendar.days.at(-1));
  return (
    <>
      <ActivityCost cost={ranking.data?.cost} date={costDate} pending={ranking.isPending} />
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
                selectPreviewDate(day);
                setCostDate(day);
              }}
            />
            <div className="overview-heatmap-footer">
              <p className="muted small">
                {calendar.total
                  ? '选择日期查看当天的请求量、归档费用和会话排行。'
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
        query={ranking}
        date={costDate}
        sort={sort}
        setSort={setSort}
        clearDate={() => setCostDate(undefined)}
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
  const [costDate, setCostDate] = useState<string>();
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
  const costRange = costDate ? (overviewDayRange(range, costDate) ?? undefined) : undefined;
  const keysQuery = useInfiniteQuery(
    activityOverviewKeysQuery(range, user, chosenKey?.tokenId, costRange),
  );
  const loadedKeys = keysQuery.data?.pages.flatMap((page) => page.items) ?? [];
  const selected = keysQuery.data?.pages[0]?.selected;
  const keys = keepSelected(loadedKeys, selected ?? chosenKey, keyValue);
  const key = chosenKey ? keys.find((item) => keyValue(item) === keyValue(chosenKey)) : undefined;
  const keyText = (item: Key) =>
    keysQuery.isPending || keysQuery.isError
      ? keyLabel(item)
      : keyOptionLabel(item, item === chosenKey && item !== selected && !loadedKeys.includes(item));
  return (
    <main className="activity-overview">
      <header className="overview-title">
        <h1>活动总览</h1>
        <p className="muted small" role="status">
          {dateRangeLabel(range)} · 本地时间 ({range.zone})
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
                setCostDate(undefined);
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
              title={key ? keyText(key) : '全部 Key'}
              disabled={!user || !keys.length}
              onChange={(event) => {
                const value = event.currentTarget.value;
                setKey(keys.find((item) => keyValue(item) === value));
              }}
            >
              <option value="">全部 Key</option>
              {keys.map((item) => (
                <option key={keyValue(item)} value={keyValue(item)}>
                  {keyText(item)}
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
        <DateRangePicker
          range={{ from: range.from, to: range.to }}
          validateCustom={overviewDates}
          maxDays={overviewMaxDays}
          apply={(bounds) => {
            setUser(user);
            setRange({ ...bounds, zone: range.zone });
            setCostDate(undefined);
          }}
        />
      </section>
      {usersQuery.isPending && !user ? <Loading label="正在载入用户…" /> : null}
      {usersQuery.isError && !usersQuery.data ? (
        <ErrorState error={usersQuery.error} retry={() => void usersQuery.refetch()} />
      ) : null}
      {user ? (
        <ScopedActivity
          key={JSON.stringify([range.from, range.to, userValue(user)])}
          range={range}
          user={user}
          selectedKey={key}
          costDate={costDate}
          setCostDate={setCostDate}
          rankingRange={costRange ?? range}
          sort={sort}
          setSort={setSort}
        />
      ) : usersQuery.isSuccess ? (
        <ActivityCost empty />
      ) : null}
      <GatewayAuditPanel />
    </main>
  );
}
