import { useQuery } from '@tanstack/react-query';
import { Link, useNavigate } from '@tanstack/react-router';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { metadataFilterFields } from '../client/conversation-filters';
import { calendarDate, customDates } from '../client/dates';
import {
  archivedCostLabel,
  dateTime,
  exactTokens,
  formatTokens,
  requestCostLabel,
  searchOperationsSummary,
  shortId,
  when,
} from '../client/format';
import { conversationsQuery, requestsQuery } from '../client/queries';
import { type AppSearch, hasFilters, openAt, validateAppSearch } from '../client/search';
import { modalOpen } from '../client/shortcuts';
import { ConversationFilters } from './ConversationFilters';
import { DateRangePicker } from './DateRangePicker';
import { EmptyState, ErrorState, Loading } from './Feedback';
import { Icon } from './Icon';
import { RequestBadges } from './RequestBadges';
import { RequestModel } from './RequestModel';

type Navigate = (next: AppSearch) => void;

const listClock = new Intl.DateTimeFormat('zh-CN', {
  hour12: false,
  hour: '2-digit',
  minute: '2-digit',
});
const listDate = new Intl.DateTimeFormat('zh-CN', {
  year: 'numeric',
  month: 'long',
  day: 'numeric',
});

function canOpenLatest(search: AppSearch) {
  return (
    search.tab === undefined &&
    search.c === undefined &&
    search.r === undefined &&
    search.sort === undefined &&
    !hasFilters(search)
  );
}

function Chip({ on, label, onClick }: { on: boolean; label: string; onClick: () => void }) {
  return (
    <button
      type="button"
      title={label}
      className={`chip${on ? ' on' : ''}`}
      aria-pressed={on}
      onClick={onClick}
    >
      {label}
    </button>
  );
}

function RequestFilters({ search, go }: { search: AppSearch; go: Navigate }) {
  return (
    <search aria-label="筛选列表">
      <fieldset className="filters">
        <legend className="sr-only">筛选</legend>
        <DateRangePicker
          range={search}
          validateCustom={customDates}
          apply={(range) => go({ ...search, ...range })}
          clear={() => go({ ...search, from: undefined, to: undefined })}
          showRange
        />
        <Chip
          on={search.status === 'error'}
          label="请求失败"
          onClick={() => go({ ...search, status: search.status === 'error' ? undefined : 'error' })}
        />
        {metadataFilterFields.map(({ key, label }) =>
          search[key] ? (
            <Chip
              key={key}
              on
              label={`${label}：${search[key]} ×`}
              onClick={() => go({ ...search, [key]: undefined })}
            />
          ) : null,
        )}
        {hasFilters(search) && (
          <button
            type="button"
            className="link small"
            onClick={() =>
              go({
                tab: search.tab,
                c: search.c,
                t: search.t,
                r: search.r,
                sort: search.sort,
              })
            }
          >
            清除筛选
          </button>
        )}
      </fieldset>
    </search>
  );
}

function useListPage(resetKey?: string) {
  const [page, setPage] = useState({ resetKey, cursors: [] as string[] });
  const ref = useRef<HTMLElement>(null);
  if (page.resetKey !== resetKey) setPage({ resetKey, cursors: [] });
  useLayoutEffect(() => {
    if (resetKey !== undefined) ref.current?.scrollTo({ top: 0 });
  }, [resetKey]);
  const open = (next: string[]) => {
    setPage({ resetKey, cursors: next });
    ref.current?.scrollTo({ top: 0 });
  };
  const { cursors } = page;
  return { cursors, cursor: cursors.at(-1), ref, open };
}

function ListPager({
  page,
  next,
}: {
  page: ReturnType<typeof useListPage>;
  next: string | null | undefined;
}) {
  if (!next && !page.cursors.length) return null;
  return (
    <div className="list-pager">
      <span role="status">第 {page.cursors.length + 1} 页</span>
      <button
        type="button"
        className="link"
        disabled={!page.cursors.length}
        onClick={() => page.open([])}
      >
        第一页
      </button>
      <button
        type="button"
        className="link"
        disabled={!page.cursors.length}
        onClick={() => page.open(page.cursors.slice(0, -1))}
      >
        上一页
      </button>
      <button
        type="button"
        className="link"
        disabled={!next}
        onClick={() => next && page.open([...page.cursors, next])}
      >
        下一页
      </button>
    </div>
  );
}

/** j / k move through rows outside text inputs. */
function useRowKeys(ids: number[], current: number | undefined, open: (id: number) => void) {
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.isComposing || event.metaKey || event.ctrlKey || event.altKey) return;
      const target = event.target as HTMLElement | null;
      if (
        target &&
        (target.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName))
      )
        return;
      if (event.key !== 'j' && event.key !== 'k') return;
      if (modalOpen()) return;
      const index = current === undefined ? -1 : ids.indexOf(current);
      const next = ids[event.key === 'j' ? index + 1 : Math.max(0, index - 1)];
      if (next !== undefined) {
        event.preventDefault();
        open(next);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [ids, current, open]);
}

export function ConversationList({
  search,
  go,
  resetKey,
}: {
  search: AppSearch;
  go: Navigate;
  resetKey?: string;
}) {
  const page = useListPage(resetKey);
  const query = useQuery(conversationsQuery(search, page.cursor));
  const navigate = useNavigate({ from: '/' });
  const rows = query.data?.rows ?? [];
  const filtered = hasFilters(search);
  const scoped =
    search.from !== undefined ||
    search.to !== undefined ||
    !!(search.model || search.user || search.token);
  const target = (id: number) => {
    const match = scoped ? rows.find((row) => row.id === id)?.match : undefined;
    if (match?.searchRecordId)
      return validateAppSearch({ tab: 'requests', r: match.searchRecordId });
    return {
      ...openAt(search, id, match?.turnIndex),
      focus: match ? ('interaction' as const) : undefined,
    };
  };
  const open = (id: number) => go(target(id));
  const latest = page.cursor === undefined && query.isSuccess ? rows[0]?.id : undefined;
  const openLatest = canOpenLatest(search);
  useEffect(() => {
    if (!openLatest || latest === undefined) return;
    void navigate({
      to: '/',
      replace: true,
      resetScroll: false,
      search: (current) => (canOpenLatest(current) ? openAt(current, latest) : current),
    });
  }, [latest, navigate, openLatest]);
  useRowKeys(
    rows.map((row) => row.id),
    search.c,
    open,
  );
  const now = Date.now();
  const today = calendarDate(now);
  return (
    <nav ref={page.ref} className="list conversation-index" aria-label="会话列表">
      <div className="list-controls">
        <ConversationFilters search={search} />
        <ListPager page={page} next={query.data?.cursor} />
      </div>
      {query.isPending ? (
        <Loading label="正在读取会话…" />
      ) : query.isError && !query.data ? (
        <ErrorState error={query.error} retry={() => void query.refetch()} />
      ) : rows.length === 0 ? (
        filtered ? (
          <EmptyState title="没有符合条件的会话">换个筛选条件，或清除筛选。</EmptyState>
        ) : (
          <EmptyState title="还没有收到记录">
            启用 new-api 里的 ContextLedger 插件后，新请求会出现在这里。
          </EmptyState>
        )
      ) : (
        <ul className="rows conversation-index-rows">
          {rows.map((row, index) => {
            const at = row.match?.at ?? row.lastAt;
            const day = calendarDate(at);
            const preview = row.match?.preview?.trim();
            const showDay =
              search.sort === undefined &&
              calendarDate(rows[index - 1]?.match?.at ?? rows[index - 1]?.lastAt) !== day;
            const title = row.title || '（无标题）';
            const user = row.user || '未知用户';
            const token = row.token || '未知 Key';
            return (
              <li key={row.id}>
                {showDay && (
                  <h3 className="conversation-index-date">
                    <time dateTime={day}>{day === today ? '今天' : listDate.format(at)}</time>
                  </h3>
                )}
                <Link
                  to="/"
                  activeOptions={{ exact: true }}
                  search={target(row.id)}
                  resetScroll={false}
                  className="row conversation-index-row"
                  aria-current={search.c === row.id ? 'true' : undefined}
                >
                  <span className="row-title" title={title}>
                    {title}
                  </span>
                  <span className="conversation-index-identity">
                    <span title={user}>{user}</span>
                    <span title={token}>
                      <Icon name="key" size={12} />
                      <span>{token}</span>
                    </span>
                  </span>
                  <time
                    className="conversation-index-time"
                    dateTime={new Date(at).toISOString()}
                    title={
                      (row.match?.timeSource === 'received' ? '收录时间 ' : '请求开始 ') +
                      dateTime(at)
                    }
                  >
                    {search.sort ? when(at, now) : listClock.format(at)}
                  </time>
                  {preview && preview !== title.trim() && (
                    <span className="latest-prompt" title={preview}>
                      <span className="sr-only">最近提问：</span>
                      {preview}
                    </span>
                  )}
                  <span className="row-meta">
                    <span
                      className="cost"
                      title={
                        scoped && row.match
                          ? '整段费用：' +
                            archivedCostLabel(row.archivedCost) +
                            ' · 范围和整段均仅统计已收录请求'
                          : '仅汇总本会话已收录请求的费用'
                      }
                    >
                      {scoped && row.match ? '范围费用 ' : ''}
                      {archivedCostLabel(scoped && row.match ? row.match.cost : row.archivedCost)}
                    </span>
                    {row.background && <span className="tag quiet">后台任务</span>}
                    {row.subagentOf && (
                      <span className="tag lineage">
                        子代理{row.agentName ? ` · ${row.agentName}` : ''} · 由 #{row.subagentOf.id}{' '}
                        启动
                      </span>
                    )}
                    {row.forkedFrom && (
                      <span className="tag lineage">分自会话 #{row.forkedFrom.id}</span>
                    )}
                    {row.forkedFromThread && (
                      <span className="tag lineage">客户端声明分自 #{row.forkedFromThread.id}</span>
                    )}
                    {row.branchCount > 0 && (
                      <span className="tag lineage">{row.branchCount} 个分支</span>
                    )}
                    {row.subagentCount > 0 && (
                      <span className="tag lineage">{row.subagentCount} 个子代理</span>
                    )}
                    {row.hasError && <span className="tag danger">最新请求失败</span>}
                  </span>
                </Link>
              </li>
            );
          })}
        </ul>
      )}
    </nav>
  );
}

export function RequestList({
  search,
  go,
  resetKey,
}: {
  search: AppSearch;
  go: Navigate;
  resetKey?: string;
}) {
  const page = useListPage(resetKey);
  const query = useQuery(requestsQuery(search, page.cursor));
  const rows = query.data?.rows ?? [];
  const target = (row: (typeof rows)[number]) =>
    validateAppSearch(
      row.conversationId !== null
        ? {
            ...search,
            c: row.conversationId,
            t: row.turnIndex ?? undefined,
            r: row.recordId,
          }
        : { ...search, c: undefined, t: undefined, r: row.recordId },
    );
  const open = (recordId: number) => {
    const row = rows.find((candidate) => candidate.recordId === recordId);
    if (row) go(target(row));
  };
  useRowKeys(
    rows.map((row) => row.recordId),
    search.r,
    open,
  );
  return (
    <nav ref={page.ref} className="list" aria-label="请求列表">
      <div className="list-controls">
        <RequestFilters search={search} go={go} />
        <ListPager page={page} next={query.data?.cursor} />
      </div>
      {query.isPending ? (
        <Loading label="正在读取请求…" />
      ) : query.isError && !query.data ? (
        <ErrorState error={query.error} retry={() => void query.refetch()} />
      ) : rows.length === 0 ? (
        <EmptyState title={hasFilters(search) ? '没有符合条件的请求' : '还没有收到记录'}>
          {hasFilters(search) ? '换个筛选条件，或清除筛选。' : '启用插件后，新请求会出现在这里。'}
        </EmptyState>
      ) : (
        <ul className="rows">
          {rows.map((row) => (
            <li key={row.recordId}>
              <Link
                to="/"
                activeOptions={{ exact: true }}
                search={target(row)}
                className="row request-row"
                aria-current={search.r === row.recordId ? 'true' : undefined}
              >
                {row.search ? (
                  <span className="row-title" title={row.requestId}>
                    <span className="tag lineage">联网搜索</span>{' '}
                    {searchOperationsSummary(row.search.operations)}
                  </span>
                ) : (
                  <span className="row-title mono" title={row.requestId}>
                    {shortId(row.requestId || '无请求编号', 8)}
                  </span>
                )}
                <span className="row-meta">
                  <span>
                    {when(row.auditAt ?? row.receivedAt)}
                    {row.timeSource === 'received' ? ' · 收录' : ''}
                  </span>
                  <span>{row.user || '未知用户'}</span>
                  <RequestModel model={row.model} thinking={row.thinking} />
                  <span
                    title={`${exactTokens(row.inputTokens) ?? '未知'} → ${exactTokens(row.outputTokens) ?? '未知'}`}
                  >
                    {formatTokens(row.inputTokens)} → {formatTokens(row.outputTokens)}
                  </span>
                  <span className="cost" title="归档中的网关计费">
                    {requestCostLabel(row.charge, row.chargeUsd)}
                  </span>
                  <RequestBadges request={row} />
                  {row.search && row.search.resultCount !== null && (
                    <span>{row.search.resultCount.toLocaleString()} 条结果</span>
                  )}
                  {row.search?.linked ? (
                    <span className="tag lineage">
                      会话 #{row.search.linked.conversationId} 的请求步骤{' '}
                      {row.search.linked.turnIndex} 使用
                    </span>
                  ) : (
                    row.conversationId === null && <span className="tag quiet">不属于会话</span>
                  )}
                </span>
              </Link>
            </li>
          ))}
        </ul>
      )}
    </nav>
  );
}
