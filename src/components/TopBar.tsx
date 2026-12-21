import { useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import {
  type KeyboardEvent as ReactKeyboardEvent,
  useContext,
  useEffect,
  useEffectEvent,
  useId,
  useRef,
  useState,
} from 'react';
import brandMark from '../assets/brand/contextledger-mark-128.png';
import { bytes, dateTime } from '../client/format';
import { lookupQuery, metricsQuery, uploadsQuery } from '../client/queries';
import { type AppSearch, validateAppSearch } from '../client/search';
import { modalOpen } from '../client/shortcuts';
import type { LookupCandidate } from '../conversation-contracts';
import { ActivityReturn } from './ActivityReturn';
import { BodyResults, SearchSelection } from './BodySearch';
import { Icon } from './Icon';
import { StorageIndicator } from './StorageIndicator';

type Navigate = (next: AppSearch) => void;

const searchFields = [
  ['user', '用户'],
  ['token', 'Key'],
  ['model', '模型'],
] as const;

function isTyping(target: EventTarget | null) {
  return (
    target instanceof HTMLElement &&
    (target.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName))
  );
}

function SearchBox({
  search,
  go,
  revisitTurn,
}: {
  search: AppSearch;
  go: Navigate;
  revisitTurn?: () => void;
}) {
  const container = useRef<HTMLElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const panel = useRef<HTMLElement>(null);
  const { select } = useContext(SearchSelection);
  const [bodyMode, setBodyMode] = useState(false);
  const [term, setTerm] = useState('');
  const activeLookup = useRef('');
  const id = useId();
  const [draft, setDraft] = useState('');
  const [expanded, setExpanded] = useState(false);
  const [submitted, setSubmitted] = useState('');
  const value = draft.trim();
  const showPanel = expanded && value.length > 0;
  const canFilterByField = value.length <= 256;
  const lookup = useQuery({
    ...lookupQuery(submitted),
    enabled: submitted.length > 0,
    staleTime: 0,
  });
  const cancelLookup = () => {
    activeLookup.current = '';
    setSubmitted('');
    setTerm('');
  };
  const dismiss = () => {
    cancelLookup();
    setExpanded(false);
  };
  const finish = () => {
    input.current?.focus();
    dismiss();
    setDraft('');
  };
  const onOutside = useEffectEvent((event: PointerEvent) => {
    if (event.target instanceof Node && !container.current?.contains(event.target)) dismiss();
  });
  useEffect(() => {
    if (!showPanel) return;
    const onPointerDown = (event: PointerEvent) => onOutside(event);
    document.addEventListener('pointerdown', onPointerDown, true);
    return () => document.removeEventListener('pointerdown', onPointerDown, true);
  }, [showPanel]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const slash =
        event.key === '/' && !event.ctrlKey && !event.metaKey && !isTyping(event.target);
      const command = event.key.toLowerCase() === 'k' && (event.ctrlKey || event.metaKey);
      if ((slash || command) && !event.isComposing && !event.altKey && !modalOpen()) {
        event.preventDefault();
        input.current?.focus();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);
  const openCandidate = (candidate: LookupCandidate) => {
    finish();
    select();
    if (candidate.conversationId !== null) {
      if (search.c === candidate.conversationId && search.t === candidate.turnIndex)
        revisitTurn?.();
      go({
        ...search,
        tab: undefined,
        focus: undefined,
        c: candidate.conversationId,
        t: candidate.turnIndex ?? undefined,
        r: undefined,
      });
    } else {
      go({
        ...search,
        tab: 'requests',
        c: undefined,
        t: undefined,
        r: candidate.recordId,
      });
    }
  };
  const handleResult = useEffectEvent((value: string, candidates: LookupCandidate[]) => {
    if (activeLookup.current !== value) return;
    if (candidates.length === 1 && candidates[0]) openCandidate(candidates[0]);
    else if (candidates.length === 0) {
      finish();
      go({ ...search, tab: undefined, title: value });
    }
  });
  const result = lookup.data;
  const settled = lookup.isSuccess && !lookup.isFetching;
  useEffect(() => {
    if (submitted && settled && result) handleResult(submitted, result.candidates);
  }, [settled, result, submitted]);
  const candidates = result?.candidates ?? [];

  function handleKeyDown(event: ReactKeyboardEvent<HTMLElement>) {
    if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) {
      if (event.key === 'Enter') event.preventDefault();
      return;
    }
    if (event.key === 'Escape' && showPanel) {
      event.preventDefault();
      input.current?.focus();
      dismiss();
    }
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
    const target = event.target;
    if (!(target instanceof HTMLElement)) return;
    if (target !== input.current && !panel.current?.contains(target)) return;
    const options = Array.from(
      panel.current?.querySelectorAll<HTMLElement>('button:not(:disabled)') ?? [],
    );
    if (!options.length) return;
    const current = options.indexOf(target);
    const direction = event.key === 'ArrowDown' ? 1 : -1;
    const next =
      current < 0
        ? direction === 1
          ? 0
          : options.length - 1
        : (current + direction + options.length) % options.length;
    event.preventDefault();
    options[next]?.focus();
  }

  return (
    <search
      ref={container}
      className="search"
      aria-label="搜索会话和请求"
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) dismiss();
      }}
      onKeyDown={handleKeyDown}
    >
      <form
        className="search-field"
        method="get"
        action="/"
        aria-labelledby={id}
        onSubmit={(event) => {
          event.preventDefault();
          if (!value) return;
          setExpanded(true);
          if (bodyMode) {
            input.current?.focus();
            setTerm(value);
            return;
          }
          activeLookup.current = value;
          if (value === submitted) void lookup.refetch();
          else setSubmitted(value);
        }}
      >
        <select
          className="search-mode"
          value={bodyMode ? 'body' : 'lookup'}
          aria-label="搜索范围"
          onChange={(e) => {
            const body = e.target.value === 'body';
            cancelLookup();
            setBodyMode(body);
            setExpanded(true);
            input.current?.focus();
            if (body && value) setTerm(value);
          }}
        >
          <option value="lookup">查找</option>
          <option value="body">正文</option>
        </select>
        <label id={id} htmlFor={`${id}-query`} className="sr-only">
          {bodyMode ? '搜索提问和答复' : '搜索会话标题、请求编号、用户、Key 或模型'}
        </label>
        <input
          ref={input}
          id={`${id}-query`}
          name={bodyMode ? undefined : 'title'}
          type="search"
          value={draft}
          onChange={(event) => {
            setDraft(event.target.value);
            cancelLookup();
            setExpanded(true);
          }}
          onFocus={() => setExpanded(true)}
          onClick={() => setExpanded(true)}
          placeholder={bodyMode ? '搜索用户提问或模型答复' : '会话标题、用户、Key 或请求编号'}
          aria-controls={showPanel ? `${id}-options` : undefined}
          maxLength={512}
          spellCheck={false}
          autoComplete="off"
        />
        <kbd title="按 /、Ctrl+K 或 ⌘K 聚焦搜索">/</kbd>
        <button type="submit" className="search-submit icon-button" aria-label="搜索">
          <Icon name="search" size={15} />
        </button>
      </form>
      {showPanel && (
        <section id={`${id}-options`} ref={panel} className="search-panel" aria-label="搜索选项">
          {bodyMode ? (
            term ? (
              <BodyResults
                search={search}
                query={term}
                open={(hit) => {
                  finish();
                  select(hit);
                  if (search.c === hit.conversationId && search.t === hit.turnIndex)
                    revisitTurn?.();
                  go({
                    ...search,
                    tab: undefined,
                    title: undefined,
                    c: hit.conversationId,
                    t: hit.turnIndex,
                    r: undefined,
                    focus: 'interaction',
                  });
                }}
              />
            ) : (
              <p className="muted small">按回车搜索提问和答复，不含工具结果和携带历史。</p>
            )
          ) : (
            <>
              {submitted && lookup.isFetching ? (
                <p className="muted" role="status">
                  正在搜索…
                </p>
              ) : submitted && lookup.isError ? (
                <p className="danger" role="alert">
                  {lookup.error.message}
                </p>
              ) : submitted && candidates.length > 1 ? (
                <>
                  <p className="muted">这个请求编号对应 {candidates.length} 条记录，选一条打开：</p>
                  <ul>
                    {candidates.map((candidate) => (
                      <li key={candidate.recordId}>
                        <button
                          type="button"
                          className="option"
                          onMouseDown={(event) => event.preventDefault()}
                          onClick={() => openCandidate(candidate)}
                        >
                          {dateTime(candidate.auditAt ?? candidate.receivedAt)} · 来源{' '}
                          {candidate.source}
                          {candidate.turnIndex
                            ? ` · 请求步骤 ${candidate.turnIndex}`
                            : ' · 单条请求'}
                        </button>
                      </li>
                    ))}
                  </ul>
                </>
              ) : null}
              <ul aria-label="按字段筛选">
                <li>
                  <button
                    type="button"
                    className="option"
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={() => {
                      cancelLookup();
                      setBodyMode(true);
                      setTerm(value);
                      input.current?.focus();
                    }}
                  >
                    搜索正文「{value}」
                  </button>
                </li>
                {searchFields.map(([key, label]) => (
                  <li key={key}>
                    <button
                      type="button"
                      className="option"
                      disabled={!canFilterByField}
                      onMouseDown={(event) => event.preventDefault()}
                      onClick={() => {
                        finish();
                        go({ ...search, [key]: value });
                      }}
                    >
                      按{label}搜索「{value}」
                    </button>
                  </li>
                ))}
              </ul>
              {!canFilterByField && (
                <p className="muted small">用户、Key 和模型筛选最多支持 256 个字符。</p>
              )}
            </>
          )}{' '}
        </section>
      )}
    </search>
  );
}

function UploadIndicator({ count }: { count: number }) {
  const [open, setOpen] = useState(false);
  const uploads = useQuery({
    ...uploadsQuery,
    enabled: open,
    refetchInterval: open ? 60_000 : false,
  });
  return (
    <details className="uploads" onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary>{count} 个未完成上传</summary>
      <div className="uploads-panel">
        <p className="muted small">
          这些请求还没有传完。同一段对话的后续请求会继续补齐，超时未补齐的会被丢弃。
        </p>
        {uploads.isPending && <p>正在读取上传详情…</p>}
        {uploads.isError && <p role="alert">暂时无法读取上传详情</p>}
        {uploads.data?.uploads.length === 0 && <p>当前没有未完成上传</p>}
        <ul>
          {uploads.data?.uploads.map((upload) => (
            <li key={upload.upload_id}>
              <span>{dateTime(upload.created_at)}</span>
              <span className="mono">{upload.hint.context?.model ?? '未知模型'}</span>
              <span>
                缺 {upload.missing_count.toLocaleString()} 块 · {bytes(upload.missing_bytes)}
              </span>
            </li>
          ))}
        </ul>
      </div>
    </details>
  );
}

export function TopBar({
  search,
  go,
  refresh,
  activity = false,
  revisitTurn,
}: {
  search: AppSearch;
  go: Navigate;
  refresh: () => void;
  activity?: boolean;
  revisitTurn?: () => void;
}) {
  const { visit } = useContext(ActivityReturn);
  const metrics = useQuery({
    ...metricsQuery,
    refetchInterval: (q) => (q.state.data?.pressure === 'cleaning' ? 3000 : 30000),
  });
  const stats = metrics.data;
  const [collapsed, setCollapsed] = useState(() => {
    try {
      return window.localStorage.getItem('cl.sidebar.collapsed') === 'true';
    } catch {
      return false;
    }
  });
  const navId = useId();
  const toggleLabel = collapsed ? '展开侧栏' : '收起侧栏';
  const toggleSidebar = () => {
    setCollapsed(!collapsed);
    try {
      window.localStorage.setItem('cl.sidebar.collapsed', String(!collapsed));
    } catch {
      /* The control still works when browser storage is unavailable. */
    }
  };
  const inRequests = !activity && search.tab === 'requests';
  const navItems = [
    {
      label: '最近会话',
      icon: 'sessions',
      to: '/',
      current: !activity && !inRequests,
      search: inRequests ? validateAppSearch({ ...search, tab: undefined, r: undefined }) : search,
    },
    {
      label: '活动总览',
      icon: 'chart',
      to: '/activity',
      current: activity,
      search: visit?.search ?? {},
    },
    {
      label: '请求记录',
      icon: 'requests',
      to: '/',
      current: inRequests,
      search: validateAppSearch({ ...search, tab: 'requests' }),
    },
  ] as const;
  return (
    <>
      <aside className="sidebar" data-collapsed={collapsed}>
        <Link
          to="/"
          search={{}}
          className="brand"
          aria-label="ContextLedger 首页"
          title="ContextLedger 首页"
        >
          <img src={brandMark} alt="" width={24} height={24} />
          <span>ContextLedger</span>
        </Link>
        <nav id={navId} className="workspace-nav" aria-label="管理视图">
          {navItems.map((item) => {
            const current = { 'aria-current': item.current ? ('page' as const) : undefined };
            return (
              <Link
                key={item.icon}
                to={item.to}
                search={item.search}
                activeOptions={{ exact: true, includeSearch: true }}
                activeProps={current}
                inactiveProps={current}
                aria-label={item.label}
                title={collapsed ? item.label : undefined}
                data-selected={item.current}
              >
                <Icon name={item.icon} size={16} />
                <span>{item.label}</span>
              </Link>
            );
          })}
        </nav>
        <button
          type="button"
          className="sidebar-toggle"
          aria-label={toggleLabel}
          aria-controls={navId}
          aria-expanded={!collapsed}
          onClick={toggleSidebar}
          title={toggleLabel}
        >
          <Icon name={collapsed ? 'expand' : 'collapse'} size={17} />
          <span>{toggleLabel}</span>
        </button>
      </aside>
      <header className="topbar">
        {!activity && visit && (
          <Link
            to="/activity"
            search={visit.search}
            replace
            resetScroll={false}
            className="activity-return"
          >
            ← 返回活动总览
          </Link>
        )}
        <SearchBox search={search} go={go} revisitTurn={revisitTurn} />
        <div className="top-status">
          {stats && stats.partialUploads > 0 && <UploadIndicator count={stats.partialUploads} />}
          {stats && <StorageIndicator stats={stats} />}
          {stats?.pressure === 'storage_pressure' && (
            <span className="danger small">空间紧张，新记录可能被拒绝</span>
          )}
          <button
            type="button"
            className="icon-button"
            aria-label={activity ? '刷新活动总览' : '刷新列表'}
            title={activity ? '刷新活动总览' : '刷新列表并回到第一页'}
            onClick={refresh}
          >
            <Icon name="refresh" />
          </button>
        </div>
      </header>
    </>
  );
}
