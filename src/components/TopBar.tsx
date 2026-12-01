import { useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import {
  type KeyboardEvent as ReactKeyboardEvent,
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
import { Icon } from './Icon';

type Navigate = (next: AppSearch) => void;

const searchFields = [
  ['user', '用户'],
  ['token', '令牌'],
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
      if (
        event.key === '/' &&
        !event.isComposing &&
        !event.metaKey &&
        !event.ctrlKey &&
        !event.altKey &&
        !isTyping(event.target) &&
        !modalOpen()
      ) {
        event.preventDefault();
        input.current?.focus();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);
  const openCandidate = (candidate: LookupCandidate) => {
    finish();
    if (candidate.conversationId !== null) {
      if (search.c === candidate.conversationId && search.t === candidate.turnIndex)
        revisitTurn?.();
      go({
        ...search,
        tab: undefined,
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
          activeLookup.current = value;
          if (value === submitted) void lookup.refetch();
          else setSubmitted(value);
        }}
      >
        <label id={id} htmlFor={`${id}-query`} className="sr-only">
          搜索会话标题、请求编号、用户、令牌或模型
        </label>
        <input
          ref={input}
          id={`${id}-query`}
          name="title"
          type="search"
          value={draft}
          onChange={(event) => {
            setDraft(event.target.value);
            cancelLookup();
            setExpanded(true);
          }}
          onFocus={() => setExpanded(true)}
          onClick={() => setExpanded(true)}
          placeholder="搜索会话标题或粘贴请求编号"
          aria-controls={showPanel ? `${id}-options` : undefined}
          maxLength={512}
          spellCheck={false}
          autoComplete="off"
        />
        <kbd title="按 / 键聚焦搜索">/</kbd>
        <button type="submit" className="search-submit icon-button" aria-label="搜索">
          <Icon name="search" size={15} />
        </button>
      </form>
      {showPanel && (
        <section id={`${id}-options`} ref={panel} className="search-panel" aria-label="搜索选项">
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
                      {dateTime(candidate.receivedAt)} · 来源 {candidate.source}
                      {candidate.turnIndex ? ` · 请求步骤 ${candidate.turnIndex}` : ' · 单条请求'}
                    </button>
                  </li>
                ))}
              </ul>
            </>
          ) : null}
          <ul aria-label="按字段筛选">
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
            <p className="muted small">用户、令牌和模型筛选最多支持 256 个字符。</p>
          )}
        </section>
      )}
    </search>
  );
}

function UploadIndicator() {
  const uploads = useQuery({ ...uploadsQuery, refetchInterval: 60_000 });
  const open = (uploads.data?.uploads ?? []).filter((upload) => upload.state === 'partial');
  if (!open.length) return null;
  return (
    <details className="uploads">
      <summary>{open.length} 个未完成上传</summary>
      <div className="uploads-panel">
        <p className="muted small">
          这些请求还没有传完。同一段对话的后续请求会继续补齐，超时未补齐的会被丢弃。
        </p>
        <ul>
          {open.slice(0, 20).map((upload) => (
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
  const metrics = useQuery(metricsQuery);
  const stats = metrics.data;
  return (
    <header className="topbar">
      <Link
        to="/"
        activeOptions={{ exact: true }}
        search={{}}
        className="brand"
        aria-label="ContextLedger 首页"
      >
        <img src={brandMark} alt="" width={28} height={28} />
        <span>ContextLedger</span>
      </Link>
      <nav className="tabs" aria-label="管理视图">
        <Link
          to="/"
          search={validateAppSearch({ ...search, tab: undefined })}
          activeOptions={{ exact: true }}
          inactiveProps={{
            'aria-current': !activity && search.tab !== 'requests' ? 'page' : undefined,
          }}
        >
          会话
        </Link>
        <Link
          to="/"
          search={validateAppSearch({ ...search, tab: 'requests' })}
          activeOptions={{ exact: true }}
          inactiveProps={{
            'aria-current': !activity && search.tab === 'requests' ? 'page' : undefined,
          }}
        >
          请求
        </Link>
        <Link to="/activity" activeOptions={{ exact: true, includeSearch: false }}>
          活动总览
        </Link>
      </nav>
      <SearchBox search={search} go={go} revisitTurn={revisitTurn} />
      <div className="top-status">
        <UploadIndicator />
        {stats && (
          <span className="quota" title={`共 ${stats.records.toLocaleString()} 条记录`}>
            {bytes(stats.allocated)} / {bytes(stats.max)}
            <meter min={0} max={stats.max} value={Math.min(stats.allocated, stats.max)} />
          </span>
        )}
        {stats?.pressure && <span className="danger small">空间紧张，新记录可能被拒绝</span>}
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
  );
}
