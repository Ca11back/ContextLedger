import { useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useId, useRef } from 'react';
import type { ActivityOverviewSort } from '../activity-overview-contracts';
import { overviewDayRange } from '../client/activity-overview';
import { count, dateTime } from '../client/format';
import {
  type ActivityRange,
  type ActivityScope,
  activityOverviewConversationsQuery,
} from '../client/queries';
import { openAt } from '../client/search';
import { ErrorState, Loading } from './Feedback';

function SortHeading({
  label,
  active,
  select,
}: {
  label: string;
  active: boolean;
  select: () => void;
}) {
  return (
    <th scope="col" aria-sort={active ? 'descending' : undefined}>
      <button type="button" aria-description="可排序" onClick={select}>
        {label} <span aria-hidden="true">↓</span>
      </button>
    </th>
  );
}

export function ActivityConversationRanking({
  range,
  date,
  scope,
  sort,
  setSort,
  clearDate,
}: {
  range: ActivityRange;
  date: string | undefined;
  scope: ActivityScope;
  sort: ActivityOverviewSort;
  setSort: (sort: ActivityOverviewSort) => void;
  clearDate: () => void;
}) {
  const caption = useId();
  const heading = useRef<HTMLHeadingElement>(null);
  const selectedRange = date ? overviewDayRange(range, date) : range;
  const query = useQuery({
    ...activityOverviewConversationsQuery(selectedRange ?? range, scope, sort),
    enabled: selectedRange !== null,
  });
  const items = selectedRange ? query.data?.items : undefined;
  const hasItems = items && items.length > 0;
  return (
    <section className="overview-card">
      <div className="overview-card-heading">
        <h2 ref={heading} tabIndex={-1}>
          会话排行
        </h2>
        <div className="overview-ranking-scope">
          <span className="muted small" aria-live="polite">
            {date ?? '整个时段'}
          </span>
          {date ? (
            <button
              type="button"
              className="link small"
              onClick={() => {
                clearDate();
                heading.current?.focus();
              }}
            >
              返回整个时段
            </button>
          ) : null}
        </div>
      </div>
      {/* biome-ignore lint/a11y/noNoninteractiveTabindex: Let keyboard users scroll the table if needed. */}
      <section className="overview-ranking-scroll" tabIndex={0} aria-labelledby={caption}>
        <table className="overview-ranking">
          <caption className="sr-only" id={caption}>
            会话排行
          </caption>
          <thead>
            <tr>
              <th scope="col">会话</th>
              <SortHeading
                label="最近活跃"
                active={sort === 'recent'}
                select={() => setSort('recent')}
              />
              <th scope="col">请求数</th>
              <SortHeading
                label="Token 用量"
                active={sort === 'tokens'}
                select={() => setSort('tokens')}
              />
            </tr>
          </thead>
          <tbody>
            {hasItems ? (
              items.map((item) => (
                <tr key={item.conversationId}>
                  <th scope="row">
                    <Link
                      to="/"
                      search={openAt({}, item.conversationId, item.turnIndex)}
                      className="link"
                    >
                      {item.title || '未命名会话'}
                    </Link>
                  </th>
                  <td className="mono">
                    <time dateTime={new Date(item.lastAt).toISOString()}>
                      {dateTime(item.lastAt)}
                    </time>
                  </td>
                  <td className="mono">{count(item.requestCount)}</td>
                  <td className={item.totalTokens === null ? 'small muted' : 'mono'}>
                    {count(item.totalTokens)}
                  </td>
                </tr>
              ))
            ) : (
              <tr>
                <td colSpan={4}>
                  {selectedRange && query.isPending ? (
                    <Loading label="正在统计会话…" />
                  ) : selectedRange && query.isError ? (
                    <ErrorState error={query.error} retry={() => void query.refetch()} />
                  ) : (
                    <p className="muted small" role="status">
                      当前筛选下没有会话。
                    </p>
                  )}
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </section>
    </section>
  );
}
