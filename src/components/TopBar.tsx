import { useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useEffect, useEffectEvent, useId, useRef, useState } from 'react';
import brandMark from '../assets/brand/contextledger-mark-128.png';
import { bytes, dateTime } from '../client/format';
import { lookupQuery, metricsQuery, uploadsQuery } from '../client/queries';
import { type AppSearch, validateAppSearch } from '../client/search';
import { modalOpen } from '../client/shortcuts';
import type { LookupCandidate } from '../conversation-contracts';
import { Icon } from './Icon';

type Navigate = (next: AppSearch) => void;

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
  const input = useRef<HTMLInputElement>(null);
  const id = useId();
  const [draft, setDraft] = useState('');
  const [submitted, setSubmitted] = useState('');
  const lookup = useQuery({
    ...lookupQuery(submitted),
    enabled: submitted.length > 0,
    staleTime: 0,
  });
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
    setSubmitted('');
    setDraft('');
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
    if (candidates.length === 1 && candidates[0]) openCandidate(candidates[0]);
    else if (candidates.length === 0) {
      setSubmitted('');
      setDraft('');
      go({ ...search, tab: undefined, title: value });
    }
  });
  const result = lookup.data;
  const settled = lookup.isSuccess && !lookup.isFetching;
  useEffect(() => {
    if (submitted && settled && result) handleResult(submitted, result.candidates);
  }, [settled, result, submitted]);
  const candidates = result?.candidates ?? [];
  const showPanel = submitted && (lookup.isFetching || lookup.isError || candidates.length > 1);
  return (
    <search className="search" aria-label="搜索会话和请求">
      <form
        className="search-field"
        method="get"
        action="/"
        aria-labelledby={id}
        onSubmit={(event) => {
          event.preventDefault();
          const value = draft.trim();
          if (value && value === submitted) void lookup.refetch();
          else setSubmitted(value);
        }}
      >
        <label id={id} htmlFor={`${id}-query`} className="sr-only">
          会话标题或请求编号
        </label>
        <input
          ref={input}
          id={`${id}-query`}
          name="title"
          type="search"
          value={draft}
          onChange={(event) => {
            setDraft(event.target.value);
            setSubmitted('');
          }}
          onKeyDown={(event) => {
            if (event.key === 'Escape' && !event.nativeEvent.isComposing) {
              setDraft('');
              setSubmitted('');
              event.currentTarget.blur();
            }
          }}
          placeholder="搜索会话标题或粘贴请求编号"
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
        <section className="search-panel" aria-label="查找结果">
          {lookup.isFetching ? (
            <p className="muted" role="status">
              正在搜索…
            </p>
          ) : lookup.isError ? (
            <p className="danger" role="alert">
              {lookup.error.message}
            </p>
          ) : candidates.length > 1 ? (
            <>
              <p className="muted">这个请求编号对应 {candidates.length} 条记录，选一条打开：</p>
              <ul>
                {candidates.map((candidate) => (
                  <li key={candidate.recordId}>
                    <button
                      type="button"
                      className="option"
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
