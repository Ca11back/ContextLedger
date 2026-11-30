import { useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useEffect, useId, useRef, useState } from 'react';
import { calendarDate, customDates, recentDays } from '../client/dates';
import {
  cost,
  count,
  partialChargeNote,
  requestIssue,
  searchOperationsSummary,
  shortId,
  when,
} from '../client/format';
import { conversationsQuery, requestsQuery } from '../client/queries';
import { type AppSearch, hasFilters, validateAppSearch } from '../client/search';
import { modalOpen } from '../client/shortcuts';
import { EmptyState, ErrorState, Loading } from './Feedback';

type Navigate = (next: AppSearch) => void;

const kindLabels = { main: '主对话', subagent: '子代理' } as const;
const fieldLabels = { user: '用户', token: '令牌', model: '模型' } as const;
const filterFields = ['user', 'token', 'model'] as const;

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

function DateFilters({ search, go }: { search: AppSearch; go: Navigate }) {
  const id = useId();
  const [invalid, setInvalid] = useState(false);
  const rangeSet = search.from !== undefined || search.to !== undefined;
  const from = calendarDate(search.from);
  const to = calendarDate(search.to);
  return (
    <>
      {([1, 7] as const).map((days) => {
        const range = recentDays(days);
        const on = search.from === range.from && search.to === range.to;
        return (
          <Chip
            key={days}
            label={days === 1 ? '今天' : '最近 7 天'}
            on={on}
            onClick={() =>
              go({ ...search, ...(on ? { from: undefined, to: undefined } : recentDays(days)) })
            }
          />
        );
      })}
      <details className="date-filter">
        <summary id={`${id}-label`} className="chip">
          自定义日期
        </summary>
        <form
          method="get"
          action="/"
          aria-labelledby={`${id}-label`}
          className="date-fields"
          onSubmit={(event) => {
            event.preventDefault();
            const form = event.currentTarget;
            const fields = new FormData(form);
            const range = customDates(String(fields.get('start')), String(fields.get('end')));
            if (!range) {
              setInvalid(true);
              return;
            }
            setInvalid(false);
            form.closest('details')?.removeAttribute('open');
            go({ ...search, ...range });
          }}
        >
          <div>
            <label htmlFor={`${id}-start`}>开始日期</label>
            <input id={`${id}-start`} type="date" name="start" defaultValue={from} />
          </div>
          <div>
            <label htmlFor={`${id}-end`}>结束日期</label>
            <input id={`${id}-end`} type="date" name="end" defaultValue={to} />
          </div>
          <button className="ghost small" type="submit">
            应用
          </button>
          {invalid && (
            <p className="danger small" role="alert">
              请输入有效日期，结束日期须等于或晚于开始日期。
            </p>
          )}
        </form>
      </details>
      {rangeSet && (
        <Chip
          on
          label={`${from || '不限开始'} 至 ${to || '不限结束'} ×`}
          onClick={() => go({ ...search, from: undefined, to: undefined })}
        />
      )}
    </>
  );
}

function FilterBar({
  search,
  go,
  conversations,
}: {
  search: AppSearch;
  go: Navigate;
  conversations: boolean;
}) {
  const title = conversations ? search.title : undefined;
  return (
    <search aria-label="筛选列表">
      <fieldset className="filters">
        <legend className="sr-only">筛选</legend>
        {conversations && (
          <fieldset className="sort">
            <legend className="sr-only">排序</legend>
            <Chip
              on={search.sort === undefined}
              label="最近"
              onClick={() => go({ ...search, sort: undefined })}
            />
            <Chip
              on={search.sort === 'cost'}
              label="Quota 从高到低"
              onClick={() => go({ ...search, sort: 'cost' })}
            />
          </fieldset>
        )}
        <DateFilters search={search} go={go} />
        {conversations &&
          (['main', 'subagent'] as const).map((kind) => (
            <Chip
              key={kind}
              on={search.kind === kind}
              label={kindLabels[kind]}
              onClick={() => go({ ...search, kind: search.kind === kind ? undefined : kind })}
            />
          ))}
        {!conversations && (
          <Chip
            on={search.status === 'error'}
            label="请求失败"
            onClick={() =>
              go({ ...search, status: search.status === 'error' ? undefined : 'error' })
            }
          />
        )}
        {!conversations && search.status === 'partial' && (
          <Chip on label="回复不完整 ×" onClick={() => go({ ...search, status: undefined })} />
        )}
        <Chip
          on={search.status === 'media'}
          label="含图片"
          onClick={() => go({ ...search, status: search.status === 'media' ? undefined : 'media' })}
        />
        {title && (
          <Chip on label={`标题：${title} ×`} onClick={() => go({ ...search, title: undefined })} />
        )}
        {title && title.length <= 256 && (
          <details className="metadata-filter">
            <summary className="chip">改按其他字段</summary>
            <div className="metadata-options">
              {filterFields.map((key) => (
                <button
                  type="button"
                  key={key}
                  className="link small"
                  onClick={() => go({ ...search, title: undefined, [key]: title })}
                >
                  {fieldLabels[key]}
                </button>
              ))}
            </div>
          </details>
        )}
        {filterFields.map((key) =>
          search[key] ? (
            <Chip
              key={key}
              on
              label={`${fieldLabels[key]}：${search[key]} ×`}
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
                pane: search.pane,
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

function useListPage() {
  const [cursors, setCursors] = useState<string[]>([]);
  const ref = useRef<HTMLElement>(null);
  const open = (next: string[]) => {
    setCursors(next);
    ref.current?.scrollTo({ top: 0 });
  };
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

export function ConversationList({ search, go }: { search: AppSearch; go: Navigate }) {
  const page = useListPage();
  const query = useQuery(conversationsQuery(search, page.cursor));
  const rows = query.data?.rows ?? [];
  const target = (id: number) =>
    validateAppSearch({ ...search, pane: undefined, c: id, t: undefined, r: undefined });
  const open = (id: number) => go(target(id));
  useRowKeys(
    rows.map((row) => row.id),
    search.c,
    open,
  );
  return (
    <nav ref={page.ref} className="list" aria-label="会话列表">
      <div className="list-controls">
        <FilterBar search={search} go={go} conversations />
        <ListPager page={page} next={query.data?.cursor} />
      </div>
      {query.isPending ? (
        <Loading label="正在读取会话…" />
      ) : query.isError && !query.data ? (
        <ErrorState error={query.error} retry={() => void query.refetch()} />
      ) : rows.length === 0 ? (
        hasFilters(search) ? (
          <EmptyState title="没有符合条件的会话">换个筛选条件，或清除筛选。</EmptyState>
        ) : (
          <EmptyState title="还没有收到记录">
            启用 new-api 里的 ContextLedger 插件后，新请求会出现在这里。
          </EmptyState>
        )
      ) : (
        <ul className="rows">
          {rows.map((row) => (
            <li key={row.id}>
              <Link
                to="/"
                activeOptions={{ exact: true }}
                search={target(row.id)}
                className="row"
                aria-current={search.c === row.id ? 'true' : undefined}
              >
                <span className="row-title">{row.title || '（无标题）'}</span>
                <span className="row-meta">
                  <span>{row.user || '未知用户'}</span>
                  <span>{row.models[0] ?? '未知模型'}</span>
                  <span>{row.ownTurns} 轮</span>
                  <span>{when(row.lastAt)}</span>
                  {cost(row.charge, row.chargeUsd) && (
                    <span
                      className="cost"
                      title={`网关计费，非上游成本${row.chargePartial ? `；${partialChargeNote}` : ''}`}
                    >
                      {cost(row.charge, row.chargeUsd)}
                    </span>
                  )}
                  {row.subagentOf && (
                    <span className="tag lineage">
                      子代理{row.agentName ? ` · ${row.agentName}` : ''} · 由 #{row.subagentOf.id}{' '}
                      启动
                    </span>
                  )}
                  {row.forkedFrom && (
                    <span className="tag lineage">分自会话 #{row.forkedFrom.id}</span>
                  )}
                  {row.branchCount > 0 && (
                    <span className="tag lineage">{row.branchCount} 个分支</span>
                  )}
                  {row.subagentCount > 0 && (
                    <span className="tag lineage">{row.subagentCount} 个子代理</span>
                  )}
                  {row.hasError && <span className="tag danger">最近一轮请求失败</span>}
                </span>
              </Link>
            </li>
          ))}
        </ul>
      )}
    </nav>
  );
}

export function RequestList({ search, go }: { search: AppSearch; go: Navigate }) {
  const page = useListPage();
  const query = useQuery(requestsQuery(search, page.cursor));
  const rows = query.data?.rows ?? [];
  const target = (row: (typeof rows)[number]) =>
    validateAppSearch(
      row.conversationId !== null
        ? {
            ...search,
            pane: undefined,
            c: row.conversationId,
            t: row.turnIndex ?? undefined,
            r: row.recordId,
          }
        : { ...search, pane: undefined, c: undefined, t: undefined, r: row.recordId },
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
        <FilterBar search={search} go={go} conversations={false} />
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
                  <span>{when(row.receivedAt)}</span>
                  <span>{row.user || '未知用户'}</span>
                  <span>{row.model || '未知模型'}</span>
                  <span>
                    {count(row.inputTokens)} → {count(row.outputTokens)}
                  </span>
                  {cost(row.charge, row.chargeUsd) && (
                    <span className="cost" title="网关计费，非上游成本">
                      {cost(row.charge, row.chargeUsd)}
                    </span>
                  )}
                  {row.completeness !== 'complete' && (
                    <span className={`tag ${row.completeness === 'error' ? 'danger' : 'warn'}`}>
                      {requestIssue(row.completeness, row.incompleteReason)}
                    </span>
                  )}
                  {row.search && row.search.resultCount !== null && (
                    <span>{row.search.resultCount.toLocaleString()} 条结果</span>
                  )}
                  {row.search?.linked ? (
                    <span className="tag lineage">
                      会话 #{row.search.linked.conversationId} 第 {row.search.linked.turnIndex}{' '}
                      轮使用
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
