import type { UseQueryResult } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useEffect, useId, useRef, useState } from 'react';
import type {
  ActivityOverviewConversation,
  ActivityOverviewConversations,
  ActivityOverviewSort,
} from '../activity-overview-contracts';
import { archivedCostLabel, count, dateTime, formatTokens } from '../client/format';
import { openAt } from '../client/search';
import { ErrorState, Loading } from './Feedback';

function UsageHint({ description }: { description: string }) {
  const id = useId();
  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (!('interestForElement' in HTMLButtonElement.prototype)) void import('interestfor');
  }, []);
  return (
    <>
      <button
        type="button"
        className="usage-hint-trigger"
        aria-label="Token 用量说明"
        aria-expanded={open}
        aria-describedby={id}
        {...{ interestfor: id }}
        popoverTarget={id}
        popoverTargetAction="show"
      >
        ?
      </button>
      <span
        id={id}
        role="tooltip"
        popover="hint"
        className="usage-hint"
        onBeforeToggle={(event) => {
          if (event.newState === 'open' && event.currentTarget.popover === 'manual') {
            event.currentTarget.popover = 'auto';
          }
        }}
        onToggle={(event) => setOpen(event.newState === 'open')}
      >
        {description}
      </span>
    </>
  );
}

function RankedUsage({ item }: { item: ActivityOverviewConversation }) {
  const { totalTokens, missingUsageRequests } = item;
  const partial = totalTokens !== null && missingUsageRequests > 0;
  return (
    <td className={totalTokens === null ? 'small muted' : 'mono'}>
      <span title={totalTokens !== null && !partial ? count(totalTokens) : undefined}>
        {partial ? '至少 ' : ''}
        {formatTokens(totalTokens)}
      </span>
      {missingUsageRequests > 0 && (
        <UsageHint
          description={`${partial ? `已知合计 ${count(totalTokens)} Token；` : ''}${count(missingUsageRequests)} 条请求缺少用量。`}
        />
      )}
    </td>
  );
}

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
  query,
  date,
  sort,
  setSort,
  clearDate,
  onOpen,
}: {
  query: UseQueryResult<ActivityOverviewConversations>;
  date: string | undefined;
  sort: ActivityOverviewSort;
  setSort: (sort: ActivityOverviewSort) => void;
  clearDate: () => void;
  onOpen?: (id: number) => void;
}) {
  const caption = useId();
  const heading = useRef<HTMLHeadingElement>(null);
  const items = query.data?.items;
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
      <p className="muted small">
        排行不含后台任务，热力图和总消耗仍计入。费用按已知 quota 排序，quota 未知的会话排在最后。
      </p>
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
              <th scope="col">会话请求数</th>
              <SortHeading
                label="Token 用量"
                active={sort === 'tokens'}
                select={() => setSort('tokens')}
              />
              <SortHeading
                label="归档费用"
                active={sort === 'cost'}
                select={() => setSort('cost')}
              />
            </tr>
          </thead>
          <tbody>
            {hasItems ? (
              items.map((item) => (
                <tr key={item.conversationId} data-ranked-conversation={item.conversationId}>
                  <th scope="row">
                    <Link
                      to="/"
                      onClick={(event) => {
                        if (
                          event.button === 0 &&
                          !event.ctrlKey &&
                          !event.metaKey &&
                          !event.shiftKey &&
                          !event.altKey
                        )
                          onOpen?.(item.conversationId);
                      }}
                      search={
                        item.searchRecordId === undefined
                          ? openAt({}, item.conversationId, item.turnIndex)
                          : { tab: 'requests', r: item.searchRecordId }
                      }
                      className="link"
                    >
                      {item.title || '未命名会话'}
                    </Link>
                  </th>
                  <td className="mono">
                    <time dateTime={new Date(item.lastAt).toISOString()}>
                      {dateTime(item.lastAt)}
                      {item.timeSource === 'received' ? ' · 收录' : ''}
                    </time>
                  </td>
                  <td className="mono">{count(item.requestCount)}</td>
                  <RankedUsage item={item} />
                  <td className="overview-ranking-cost cost">{archivedCostLabel(item.cost)}</td>
                </tr>
              ))
            ) : (
              <tr>
                <td colSpan={5}>
                  {query.isPending ? (
                    <Loading label="正在统计会话…" />
                  ) : query.isError ? (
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
