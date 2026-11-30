import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { CatchBoundary, Link } from '@tanstack/react-router';
import {
  lazy,
  type ReactNode,
  Suspense,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { hasActivityCalendar } from '../client/activity';
import {
  cacheHit,
  clock,
  cost,
  count,
  dateTime,
  dateTimeRange,
  duration,
  hitRate,
  partialChargeNote,
  requestIssue,
  searchOperationsSummary,
  shortId,
  tokens,
} from '../client/format';
import {
  conversationQuery,
  fragmentsQuery,
  recordViewQuery,
  requestQuery,
} from '../client/queries';
import { useSentinel } from '../client/reader-sentinel';
import {
  earlierRanges,
  earlierStart,
  initialStart,
  mainStart,
  type ReadingStart,
  useReadingPosition,
} from '../client/reading';
import { type AppSearch, openAt, validateAppSearch } from '../client/search';
import { modalOpen } from '../client/shortcuts';
import { buildTranscript, type TurnView } from '../client/transcript';
import type {
  ConversationDetail,
  ConversationRow,
  RequestRow,
  TurnSummary,
} from '../conversation-contracts';
import { EmptyState, ErrorState, Loading } from './Feedback';
import { Icon } from './Icon';
import { LeadingHistory, MessageList } from './Message';
import { RawBrowser, RawDrawer } from './RawDrawer';
import { SearchOperations } from './Search';

const resetText = {
  window_changed: '上下文在这里发生了变化（客户端换了上下文窗口，常见于压缩）',
  no_prefix: '上下文在这里发生了变化（无法和前面的内容对上）',
} as const;

// Limit the initial read even when folded history takes up several fragment pages.
const FIRST_SCREEN_PAGE_LIMIT = 6;

const ConversationActivity = lazy(() => import('./ConversationActivity'));

function useFragments(
  id: number,
  startTurn: number | undefined,
  untilTurn?: number,
  mode: 'at' | 'from' = 'at',
  windowKey?: string,
) {
  const options = fragmentsQuery(id, startTurn, mode);
  const query = useInfiniteQuery({
    ...options,
    queryKey: windowKey === undefined ? options.queryKey : [...options.queryKey, windowKey],
  });
  const fragments = useMemo(
    () => query.data?.pages.flatMap((page) => page.fragments) ?? [],
    [query.data],
  );
  const { turns, lastSeen } = useMemo(() => {
    const all = buildTranscript(fragments);
    const lastSeen = all.at(-1)?.turn.turnIndex ?? 0;
    return {
      lastSeen,
      turns: untilTurn === undefined ? all : all.filter((turn) => turn.turn.turnIndex <= untilTurn),
    };
  }, [fragments, untilTurn]);
  return { query, turns, lastSeen };
}

function scrollToTurn(box: HTMLElement, turn: HTMLElement) {
  box.scrollTop += turn.getBoundingClientRect().top - box.getBoundingClientRect().top;
}

function TurnDetails({ turn }: { turn: TurnSummary }) {
  const [copied, setCopied] = useState(false);
  const turnCost = cost(turn.charge, turn.chargeUsd);
  const turnCache = cacheHit(turn.cacheReadTokens, turn.inputTotalTokens);
  return (
    <details className="turn-details">
      <summary>请求详情</summary>
      <dl className="turn-meta">
        {turn.requestId && (
          <>
            <dt>请求编号</dt>
            <dd>
              <span className="mono">{turn.requestId}</span>{' '}
              <button
                type="button"
                className="link small"
                onClick={() => {
                  void navigator.clipboard
                    ?.writeText(turn.requestId)
                    .then(() => {
                      setCopied(true);
                      setTimeout(() => setCopied(false), 1500);
                    })
                    .catch(() => {});
                }}
              >
                {copied ? '已复制' : '复制'}
              </button>
            </dd>
          </>
        )}
        {turn.model && (
          <>
            <dt>模型</dt>
            <dd>{turn.model}</dd>
          </>
        )}
        <dt>收录时间</dt>
        <dd>{dateTime(turn.receivedAt)}</dd>
        <dt>输入 / 输出</dt>
        <dd>{tokens(turn.inputTokens, turn.outputTokens)}</dd>
        <dt>耗时</dt>
        <dd>{duration(turn.durationMs)}</dd>
        {turnCost && (
          <>
            <dt>网关计费</dt>
            <dd>
              <span className="cost" title="网关计费，非上游成本">
                {turnCost}
              </span>
            </dd>
          </>
        )}
        {turnCache && (
          <>
            <dt>输入缓存</dt>
            <dd>
              {turnCache}
              {turn.cacheWriteTokens != null && ` · 写入 ${count(turn.cacheWriteTokens)} tokens`}
              {turn.inputTotalTokens != null && ` · 总输入 ${count(turn.inputTotalTokens)} tokens`}
            </dd>
          </>
        )}
        {turn.stopReason && (
          <>
            <dt>停止原因</dt>
            <dd>{turn.stopReason}</dd>
          </>
        )}
      </dl>
    </details>
  );
}

export function TurnBlock({
  view,
  anchored,
  openRaw,
  spurs,
  search,
  streamOpen = false,
}: {
  view: TurnView;
  anchored: boolean;
  openRaw: (recordId: number, title: string) => void;
  spurs: { id: number; title: string }[];
  search: AppSearch;
  /** The fragments stream may still continue this turn (last turn received, more pages). */
  streamOpen?: boolean;
}) {
  const { turn } = view;
  // Only the last message received can still get its first chunks; the stream is ordered.
  const pendingId = streamOpen ? view.messages.at(-1)?.messageId : undefined;
  const carried = view.messages.filter((message) => message.leadingHistory);
  const own = view.messages.filter((message) => !message.leadingHistory);
  const node = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    const turn = node.current;
    const box = turn?.closest<HTMLElement>('.transcript-scroll');
    if (anchored && turn && box) scrollToTurn(box, turn);
  }, [anchored]);
  // Failed and superseded attempts fold to their head; the next turn usually resends their
  // content. null = default (expanded only when this turn is the search hit).
  const foldable = turn.completeness === 'error' || turn.superseded === true;
  const [toggled, setToggled] = useState<boolean | null>(null);
  const expanded = !foldable || (toggled ?? anchored);
  const issue = requestIssue(turn.completeness, turn.incompleteReason);
  return (
    <>
      {view.reset && (
        <div className="reset" role="note">
          {resetText[view.reset]}
        </div>
      )}
      <article
        ref={node}
        id={`turn-${turn.turnIndex}`}
        className={`turn${anchored ? ' anchored' : ''}${turn.superseded ? ' superseded' : ''}${expanded ? '' : ' collapsed'}`}
        aria-label={`第 ${turn.turnIndex} 轮${anchored ? '，已定位' : ''}`}
      >
        <div className="rail" aria-hidden="true">
          <span className="node">{turn.turnIndex}</span>
        </div>
        <div className="turn-body">
          <div className="turn-head">
            <strong className="turn-label">第 {turn.turnIndex} 轮</strong>
            {anchored && <span className="found">已定位</span>}
            <span>{clock(turn.receivedAt)}</span>
            {turn.retryOf ? <span className="tag quiet">重试第 {turn.retryOf} 轮</span> : null}
            {issue && (
              <span className={`tag ${turn.completeness === 'error' ? 'danger' : 'warn'}`}>
                {issue}
              </span>
            )}
            {turn.superseded && !expanded && <span className="tag quiet">已被下一轮重试取代</span>}
            {foldable && (
              <button
                type="button"
                className="link small"
                aria-expanded={expanded}
                aria-controls={expanded ? `turn-${turn.turnIndex}-content` : undefined}
                onClick={() => setToggled(!expanded)}
              >
                {expanded ? '收起' : '展开'}
              </button>
            )}
            <button
              type="button"
              className="link raw-link"
              onClick={() => openRaw(turn.recordId, `第 ${turn.turnIndex} 轮的原始数据`)}
            >
              原始数据
            </button>
            <TurnDetails turn={turn} />
          </div>
          {expanded && (
            <div className="turn-content" id={`turn-${turn.turnIndex}-content`}>
              {turn.parentOutputIncomplete && (
                <p className="note">
                  上一轮的回复记录不完整。如果客户端在这次请求里带上了收到的回复，可以在下方开头看到，可能和上一轮重复。
                </p>
              )}
              {carried.length > 0 && (
                <LeadingHistory
                  messages={carried}
                  label={view.reset ? '变化后的上下文' : '首条请求携带的历史'}
                  pendingId={pendingId}
                  search={search}
                />
              )}
              <MessageList messages={own} pendingId={pendingId} search={search} />
              {turn.superseded ? (
                <p className="note">
                  {turn.completeness === 'error'
                    ? '这次请求失败，'
                    : turn.completeness === 'partial'
                      ? '这次回复记录不完整，'
                      : ''}
                  客户端在后面用同样的内容重试了。
                </p>
              ) : (
                <>
                  {turn.completeness === 'partial' && (
                    <p className="note">
                      这里只显示已记录的回复。如果客户端在后续请求里带上了收到的回复，可以在后续轮次开头查看。
                    </p>
                  )}
                  {turn.completeness === 'error' &&
                    own.every((message) => message.side === 'input') && (
                      <p className="note">这次请求失败，记录里没有回复内容。详情见原始数据。</p>
                    )}
                </>
              )}
            </div>
          )}
        </div>
      </article>
      {spurs.map((spur) => (
        <div className="spur" key={spur.id}>
          <div className="rail" aria-hidden="true">
            <span className="bend" />
          </div>
          <p>
            此处分出{' '}
            <Link
              to="/"
              activeOptions={{ exact: true }}
              search={openAt(search, spur.id)}
              className="link"
            >
              会话 #{spur.id}「{spur.title || '无标题'}」
            </Link>
          </p>
        </div>
      ))}
    </>
  );
}

function InheritedTurns({
  detail,
  search,
  openRaw,
}: {
  detail: ConversationDetail;
  search: AppSearch;
  openRaw: (recordId: number, title: string) => void;
}) {
  const source = detail.forkedFrom;
  const [open, setOpen] = useState(false);
  if (!source) return null;
  if (source.removed)
    return (
      <div className="inherited">
        <span>前 {source.turn} 轮来自另一段会话，来源已被容量清理删除。</span>
      </div>
    );
  return (
    <div className="inherited-wrap">
      <div className="inherited">
        <span>
          前 {source.turn} 轮来自会话 #{source.id}，已折叠（时间、用量、费用都算在会话 #{source.id}
          ）
        </span>
        <span className="inherited-actions">
          <button type="button" className="link small" onClick={() => setOpen(!open)}>
            {open ? '收起' : `展开前 ${source.turn} 轮`}
          </button>
          <Link
            to="/"
            activeOptions={{ exact: true }}
            search={openAt(search, source.id, source.turn)}
            className="link small"
          >
            打开会话 #{source.id}
          </Link>
        </span>
      </div>
      {open && (
        <InheritedBody id={source.id} until={source.turn} openRaw={openRaw} search={search} />
      )}
    </div>
  );
}

function InheritedBody({
  id,
  until,
  openRaw,
  search,
}: {
  id: number;
  until: number;
  openRaw: (recordId: number, title: string) => void;
  search: AppSearch;
}) {
  const { query, turns, lastSeen } = useFragments(id, undefined, until);
  const { hasNextPage, isFetching, isFetchNextPageError, fetchNextPage } = query;
  // Keep reading until a turn after `until` appears, so the last inherited turn is complete.
  const more = lastSeen <= until && hasNextPage;
  useEffect(() => {
    if (more && !isFetching && !isFetchNextPageError) void fetchNextPage();
  }, [more, isFetching, isFetchNextPageError, fetchNextPage]);
  if (query.isPending) return <Loading label="正在载入继承的轮次…" />;
  if (query.isError && !query.data)
    return <ErrorState error={query.error} retry={() => void query.refetch()} />;
  return (
    <div className="inherited-body">
      {turns.map((view, index) => (
        <TurnBlock
          key={view.turn.turnIndex}
          view={view}
          anchored={false}
          openRaw={openRaw}
          spurs={[]}
          search={search}
          streamOpen={more && index === turns.length - 1}
        />
      ))}
      {more && isFetchNextPageError && !isFetching && (
        <button type="button" className="link small load-more" onClick={() => void fetchNextPage()}>
          继续载入
        </button>
      )}
    </div>
  );
}

export function ConversationHeader({
  detail,
  search,
  controls,
}: {
  detail: ConversationDetail;
  search: AppSearch;
  controls?: ReactNode;
}) {
  const c = detail.conversation;
  const title = c.title || '（无标题）';
  return (
    <header className="reader-head conversation-head">
      <Link
        to="/"
        activeOptions={{ exact: true }}
        search={validateAppSearch({ ...search, pane: 'list' })}
        className="link back"
      >
        <Icon name="left" size={14} /> {search.tab === 'requests' ? '请求列表' : '会话列表'}
      </Link>
      <div className="conversation-heading">
        <h1 title={title}>{title}</h1>
        {controls}
      </div>
      <ConversationMetadata detail={detail} search={search} />
    </header>
  );
}

function ConversationMetadata({
  detail,
  search,
}: {
  detail: ConversationDetail;
  search: AppSearch;
}) {
  const c = detail.conversation;
  const rate = hitRate(c.cacheReadTokens, c.inputTotalTokens);
  const totalCost = cost(c.charge, c.chargeUsd);
  return (
    <div className="conversation-metadata-content">
      <p className="facts">
        <span>
          用户 <b>{c.user || '未知'}</b>
        </span>
        <span>
          令牌 <b>{c.token || '未知'}</b>
        </span>
        <span>
          模型 <b>{c.models.join('、') || '未知'}</b>
          {c.moreModels ? ' 等' : ''}
        </span>
        {c.inheritedTurns > 0 && (
          <span>
            继承 <b>{c.inheritedTurns}</b> 轮
          </span>
        )}
        <span>
          输入 <b>{count(c.inputTokens)}</b> · 输出 <b>{count(c.outputTokens)}</b> tokens
        </span>
        {totalCost ? (
          <span className="cost" title="网关计费，非上游成本">
            <b>{totalCost}</b> <span className="muted">· 网关计费，非上游成本</span>
          </span>
        ) : (
          <span className="muted">费用未知</span>
        )}
        {totalCost && c.chargePartial && <span className="muted">{partialChargeNote}</span>}
        {(c.cacheReadTokens != null || c.cacheWriteTokens != null) && (
          <span>
            缓存读取 <b>{count(c.cacheReadTokens ?? null)}</b> · 写入{' '}
            <b>{count(c.cacheWriteTokens ?? null)}</b>
            {rate && ` · 命中率 ${rate}`}
          </span>
        )}
        {c.searchCount > 0 && (
          <span title="费用合计已包含这些搜索请求">
            含联网搜索 <b>{c.searchCount.toLocaleString()}</b> 次
          </span>
        )}
        <span className="muted">
          {dateTimeRange(c.firstAt, c.lastAt)} · {count(c.ownTurns)} 轮
        </span>
      </p>
      {detail.subagentOf && (
        <p className="banner">
          <Icon name="agent" />
          <span>
            子代理{c.agentName ? `「${c.agentName}」` : ''}，
            {detail.subagentOf.removed ? (
              '启动它的会话已被容量清理删除'
            ) : (
              <>
                由{' '}
                <Link
                  to="/"
                  activeOptions={{ exact: true }}
                  search={openAt(search, detail.subagentOf.id)}
                  className="link"
                >
                  会话 #{detail.subagentOf.id}「{detail.subagentOf.title ?? '无标题'}」
                </Link>{' '}
                启动
              </>
            )}
            （客户端声明）。
          </span>
        </p>
      )}
      {detail.forkedFrom && !detail.forkedFrom.removed && (
        <p className="banner">
          <Icon name="fork" />
          <span>
            从{' '}
            <Link
              to="/"
              activeOptions={{ exact: true }}
              search={openAt(search, detail.forkedFrom.id)}
              className="link"
            >
              会话 #{detail.forkedFrom.id}「{detail.forkedFrom.title ?? '无标题'}」
            </Link>{' '}
            第 {detail.forkedFrom.turn} 轮分出。
          </span>
        </p>
      )}
      {detail.subagentCount > 0 && detail.subagentsPreview.length > 0 && (
        <p className="agents">
          这段会话启动了 {detail.subagentCount} 个子代理（客户端声明）：
          {detail.subagentsPreview.map((agent, index) => (
            <span key={agent.id}>
              {index > 0 && '、'}
              <Link
                to="/"
                activeOptions={{ exact: true }}
                search={openAt(search, agent.id)}
                className="link"
              >
                {agent.agentName ?? `会话 #${agent.id}`}
              </Link>
            </span>
          ))}
          {detail.subagentCount > detail.subagentsPreview.length && ' 等'}
        </p>
      )}
    </div>
  );
}

/**
 * Earlier turns [from, until) loaded above the main stream. Reads pages until a turn at or after
 * `until` appears (so the last turn here is complete) and reports when it has everything.
 */
function EarlierTurns({
  id,
  from,
  until,
  search,
  openRaw,
  spursAt,
  onDone,
}: {
  id: number;
  from: number;
  until: number;
  search: AppSearch;
  openRaw: (recordId: number, title: string) => void;
  spursAt: Map<number, { id: number; title: string }[]>;
  onDone: (from: number, done: boolean) => void;
}) {
  const { query, turns, lastSeen } = useFragments(id, from, until - 1, 'from');
  const { hasNextPage, isFetching, isFetchNextPageError, fetchNextPage } = query;
  const more = query.data !== undefined && lastSeen < until && hasNextPage;
  const done = query.data !== undefined && !more;
  useEffect(() => {
    if (more && !isFetching && !isFetchNextPageError) void fetchNextPage();
  }, [more, isFetching, isFetchNextPageError, fetchNextPage]);
  useEffect(() => onDone(from, done), [from, done, onDone]);
  if (query.isPending) return <Loading label="正在载入前面的轮次…" />;
  if (query.isError && !query.data)
    return <ErrorState error={query.error} retry={() => void query.refetch()} />;
  return (
    <>
      {turns.map((view, index) => (
        <TurnBlock
          key={view.turn.turnIndex}
          view={view}
          anchored={false}
          openRaw={openRaw}
          spurs={spursAt.get(view.turn.turnIndex) ?? []}
          search={search}
          streamOpen={more && index === turns.length - 1}
        />
      ))}
      {more && isFetchNextPageError && !isFetching && (
        <button type="button" className="link small load-more" onClick={() => void fetchNextPage()}>
          继续载入
        </button>
      )}
    </>
  );
}

export function JumpControls({
  toTop,
  toEnd,
  toActivity,
}: {
  toTop: () => void;
  toEnd: () => void;
  toActivity?: () => void;
}) {
  return (
    <div className="reader-jumps">
      {toActivity && (
        <button type="button" className="jump-button" aria-haspopup="dialog" onClick={toActivity}>
          会话活动
        </button>
      )}
      <button type="button" className="jump-button" title="从第 1 轮开始阅读" onClick={toTop}>
        ↑ 回到开头
      </button>
      <button type="button" className="jump-button" title="跳到最新一轮" onClick={toEnd}>
        ↓ 最新
      </button>
    </div>
  );
}

function ActivityDialog({
  conversation,
  search,
  dismiss,
  selectTurn,
}: {
  conversation: ConversationRow;
  search: AppSearch;
  dismiss: () => void;
  selectTurn: (turn: number) => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  useLayoutEffect(() => {
    const node = dialog.current;
    if (node && !node.open) node.showModal();
  }, []);
  return (
    <dialog
      ref={dialog}
      className="conversation-activity"
      aria-labelledby={titleId}
      onClose={dismiss}
    >
      <header className="activity-dialog-head">
        <h2 id={titleId}>会话活动</h2>
        <button
          type="button"
          className="icon-button"
          aria-label="关闭会话活动"
          onClick={() => dialog.current?.close()}
        >
          <Icon name="close" size={18} />
        </button>
      </header>
      <div className="activity-dialog-body">
        <CatchBoundary
          getResetKey={() => ''}
          errorComponent={({ error }) => (
            <ErrorState
              error={error instanceof Error ? error : new Error(String(error))}
              title="无法显示会话活动"
            />
          )}
        >
          <Suspense fallback={<Loading label="正在打开会话活动…" />}>
            <ConversationActivity
              conversation={conversation}
              search={search}
              selectTurn={(turn) => {
                dialog.current?.close();
                selectTurn(turn);
              }}
            />
          </Suspense>
        </CatchBoundary>
      </div>
    </dialog>
  );
}

export function ConversationReader({ id, search }: { id: number; search: AppSearch }) {
  const detail = useQuery(conversationQuery(id));
  const [view, setView] = useState(() => ({
    routeTurn: search.t,
    start: initialStart(search.t),
    revision: 0,
  }));
  const [activityOpen, setActivityOpen] = useState(false);
  const instance = useId();
  const restart = (start: ReadingStart) =>
    setView((current) => ({ routeTurn: search.t, start, revision: current.revision + 1 }));
  if (view.routeTurn !== search.t) restart(initialStart(search.t));

  if (detail.isPending) return <Loading label="正在打开会话…" />;
  if (detail.isError)
    return <ErrorState error={detail.error} retry={() => void detail.refetch()} />;
  const c = detail.data.conversation;
  const main = mainStart(view.start, detail.data.lastTurnIndex);
  // A jump starts a fresh fragment stream at its target, even if a previously cached
  // stream has already paged through later turns.
  const windowKey = `${instance}:${view.revision}:${main}`;
  return (
    <div className="conversation-reader">
      <ConversationHeader
        detail={detail.data}
        search={search}
        controls={
          <JumpControls
            toTop={() => restart({ kind: 'top' })}
            toEnd={() => restart({ kind: 'tail' })}
            toActivity={
              hasActivityCalendar(c.firstAt, c.lastAt, c.ownTurns)
                ? () => setActivityOpen(true)
                : undefined
            }
          />
        }
      />
      <ConversationTranscript
        key={windowKey}
        windowKey={windowKey}
        detail={detail.data}
        start={view.start}
        main={main}
        search={search}
      />
      {activityOpen && (
        <ActivityDialog
          conversation={c}
          search={search}
          dismiss={() => setActivityOpen(false)}
          selectTurn={(turn) => {
            if (search.t === turn) restart({ kind: 'anchor', turn });
          }}
        />
      )}
    </div>
  );
}

function ConversationTranscript({
  windowKey,
  detail,
  start,
  main,
  search,
}: {
  windowKey: string;
  detail: ConversationDetail;
  start: ReadingStart;
  main: number;
  search: AppSearch;
}) {
  const id = detail.conversation.id;
  const anchor = start.kind === 'anchor' ? start.turn : undefined;
  const followEnd = start.kind === 'tail';
  const [earlier, setEarlier] = useState<number[]>([]);
  const [done, setDone] = useState<ReadonlySet<number>>(() => new Set());
  const { query, turns, lastSeen } = useFragments(
    id,
    main,
    undefined,
    anchor === undefined ? 'from' : 'at',
    windowKey,
  );
  const { ref: threadRef, scroller, release } = useReadingPosition(followEnd);
  const [raw, setRaw] = useState<{ recordId: number; title: string } | null>(null);
  const openRaw = useCallback((recordId: number, title: string) => setRaw({ recordId, title }), []);
  const closeRaw = useCallback(() => setRaw(null), []);
  const { hasNextPage, isFetching, isFetchingNextPage, isFetchNextPageError, fetchNextPage } =
    query;
  const loadNext = useCallback(() => void fetchNextPage({ cancelRefetch: false }), [fetchNextPage]);
  const canLoadNext = hasNextPage && !isFetching;
  // Fill only the known latest window. A single response may end inside a large turn.
  const fillTail =
    followEnd && canLoadNext && !isFetchNextPageError && lastSeen <= (detail.lastTurnIndex ?? 0);
  useEffect(() => {
    if (fillTail) loadNext();
  }, [fillTail, loadNext]);
  const endOfContent = useRef<HTMLDivElement>(null);
  const firstScreenFilled = useRef(false);
  const pageCount = query.data?.pages.length ?? 0;
  useEffect(() => {
    const end = endOfContent.current;
    if (
      start.kind !== 'top' ||
      firstScreenFilled.current ||
      !scroller?.clientHeight ||
      !end ||
      !canLoadNext ||
      isFetchNextPageError
    )
      return;

    // The marker precedes pagination controls and bottom padding, which do not fill the screen.
    if (
      pageCount >= FIRST_SCREEN_PAGE_LIMIT ||
      end.getBoundingClientRect().top - scroller.getBoundingClientRect().top + scroller.scrollTop >=
        scroller.clientHeight ||
      modalOpen()
    ) {
      firstScreenFilled.current = true;
      return;
    }
    loadNext();
  }, [start.kind, scroller, canLoadNext, isFetchNextPageError, pageCount, loadNext]);
  const bottom = useSentinel({
    enabled: canLoadNext && !isFetchNextPageError && !fillTail,
    load: loadNext,
    root: scroller,
    direction: 'down',
  });
  const lowest = earlier.at(-1) ?? main;
  const atBeginning = lowest <= 1;
  const earlierBusy = earlier.length > 0 && !done.has(lowest);
  const canLoadEarlier = query.data !== undefined && !atBeginning && !earlierBusy;
  const loadEarlier = useCallback(() => {
    setEarlier((current) =>
      (current.at(-1) ?? main) === lowest ? [...current, earlierStart(lowest)] : current,
    );
  }, [lowest, main]);
  const onDone = useCallback(
    (from: number, value: boolean) =>
      setDone((previous) => {
        if (previous.has(from) === value) return previous;
        const next = new Set(previous);
        if (value) next.add(from);
        else next.delete(from);
        return next;
      }),
    [],
  );
  const top = useSentinel({
    enabled: canLoadEarlier,
    load: loadEarlier,
    root: scroller,
    direction: 'up',
  });
  // [ and ] step between turns, or load at the edge of the current window.
  useEffect(() => {
    if (!scroller) return;
    const onKey = (event: KeyboardEvent) => {
      if (
        event.defaultPrevented ||
        event.isComposing ||
        event.metaKey ||
        event.ctrlKey ||
        event.altKey
      )
        return;
      if (event.key !== '[' && event.key !== ']') return;
      if (modalOpen() || getComputedStyle(scroller).visibility !== 'visible') return;
      if (
        event.target instanceof Element &&
        event.target.closest('input, textarea, select, [contenteditable]')
      )
        return;
      const nodes = [...scroller.querySelectorAll<HTMLElement>('.turn')];
      const line = scroller.getBoundingClientRect().top + 4;
      const found = nodes.findIndex((node) => node.getBoundingClientRect().top > line);
      const index = found === -1 ? nodes.length : found;
      const next = nodes[event.key === ']' ? index : index - 2];
      release();
      if (next) scrollToTurn(scroller, next);
      else if (event.key === '[' && canLoadEarlier) loadEarlier();
      else if (event.key === ']' && canLoadNext) loadNext();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [scroller, release, canLoadEarlier, loadEarlier, canLoadNext, loadNext]);
  const spursAt = useMemo(() => {
    const map = new Map<number, { id: number; title: string }[]>();
    for (const branch of detail.branchesPreview)
      map.set(branch.atTurn, [...(map.get(branch.atTurn) ?? []), branch]);
    return map;
  }, [detail.branchesPreview]);
  // Inherited turns precede turn 1; show them only once the beginning is loaded.
  const beginningLoaded =
    atBeginning && (earlier.length > 0 ? done.has(lowest) : query.data !== undefined);
  return (
    <>
      {/* biome-ignore lint/a11y/noNoninteractiveTabindex: The independent scrollport needs keyboard focus. */}
      <section className="transcript-scroll" aria-label="会话正文" tabIndex={0}>
        <div className="thread" ref={threadRef}>
          {!atBeginning && query.data !== undefined && (
            <div ref={top} className="sentinel top-sentinel">
              {canLoadEarlier && (
                <button type="button" className="ghost earlier" onClick={loadEarlier}>
                  载入前面的轮次（从第 {earlierStart(lowest)} 轮开始）
                </button>
              )}
            </div>
          )}
          {beginningLoaded && <InheritedTurns detail={detail} search={search} openRaw={openRaw} />}
          {earlierRanges(main, earlier).map((range) => (
            <EarlierTurns
              key={range.from}
              id={id}
              from={range.from}
              until={range.until}
              search={search}
              openRaw={openRaw}
              spursAt={spursAt}
              onDone={onDone}
            />
          ))}
          {query.isPending ? (
            <Loading label="正在载入对话内容…" />
          ) : query.isError && !query.data ? (
            <ErrorState error={query.error} retry={() => void query.refetch()} />
          ) : turns.length === 0 && earlier.length === 0 ? (
            <EmptyState title="这段会话没有可显示的内容" />
          ) : (
            turns.map((turnView, index) => (
              <TurnBlock
                key={turnView.turn.turnIndex}
                view={turnView}
                anchored={anchor !== undefined && anchor === turnView.turn.turnIndex}
                openRaw={openRaw}
                spurs={spursAt.get(turnView.turn.turnIndex) ?? []}
                search={search}
                streamOpen={hasNextPage && index === turns.length - 1}
              />
            ))
          )}
          <div ref={endOfContent} />
          <div ref={bottom} className="sentinel">
            {isFetchingNextPage && <Loading label="正在载入后面的内容…" />}
            {canLoadNext && (
              <button type="button" className="link small load-more" onClick={loadNext}>
                {isFetchNextPageError ? '重试载入后面的内容' : '继续载入'}
              </button>
            )}
            {!hasNextPage && turns.length > 0 && <p className="end">会话到这里结束。</p>}
          </div>
        </div>
      </section>
      {raw && <RawDrawer recordId={raw.recordId} title={raw.title} close={closeRaw} />}
    </>
  );
}

/** Where a search request stores the text it returned to the model. */
export const SEARCH_OUTPUT_PATH = ['report', 'response', 'body', 'output'];

type RequestSearch = NonNullable<RequestRow['search']>;

/**
 * Paged output text of a search request, read through the bounded record view. Shows the text only
 * when the stored output is a string; anything else stays in the raw browser.
 */
export function SearchOutput({ recordId }: { recordId: number }) {
  const [offsets, setOffsets] = useState<number[]>([0]);
  const offset = offsets.at(-1) ?? 0;
  const query = useQuery(recordViewQuery(recordId, SEARCH_OUTPUT_PATH, offset));
  if (query.isPending) return <Loading label="正在读取搜索输出…" />;
  if (query.isError || query.data.node.kind !== 'string')
    return <p className="muted small">没有记录到可读的搜索输出，可查看原始数据。</p>;
  const view = query.data;
  const next = view.nextOffset;
  return (
    <section className="search-output" aria-label="搜索输出">
      <h2 className="section-label">搜索返回给模型的文本</h2>
      <div className="text mono-block">{view.text ?? ''}</div>
      {(view.offset > 0 || next !== null) && (
        <div className="raw-pager">
          <button
            type="button"
            className="ghost"
            disabled={offsets.length < 2}
            onClick={() => setOffsets((previous) => previous.slice(0, -1))}
          >
            上一页
          </button>
          <span>
            {view.offset.toLocaleString()}–{(next ?? view.total).toLocaleString()} /{' '}
            {view.total.toLocaleString()} 字
          </span>
          <button
            type="button"
            className="ghost"
            disabled={next === null}
            onClick={() => {
              if (next !== null) setOffsets((previous) => [...previous, next]);
            }}
          >
            下一页
          </button>
        </div>
      )}
    </section>
  );
}

/** Operations, result count and the consuming turn of one search request. */
export function SearchFacts({ info, search }: { info: RequestSearch; search: AppSearch }) {
  return (
    <section className="search-facts" aria-label="搜索操作">
      <p className="facts">
        <span>
          <b>联网搜索</b> · {info.operations.length.toLocaleString()} 项操作
        </span>
        {info.resultCount !== null && (
          <span>
            <b>{info.resultCount.toLocaleString()}</b> 条结果
          </span>
        )}
      </p>
      <SearchOperations operations={info.operations} />
      {info.linked ? (
        <p className="note">
          这次搜索的输出被{' '}
          <Link
            to="/"
            activeOptions={{ exact: true }}
            search={openAt(search, info.linked.conversationId, info.linked.turnIndex)}
            className="link"
          >
            会话 #{info.linked.conversationId} 第 {info.linked.turnIndex} 轮
          </Link>{' '}
          的工具结果使用，费用计入该会话。
        </p>
      ) : (
        <p className="note">
          没有找到唯一使用这次搜索输出的工具结果，所以没有关联到会话，费用也不计入任何会话。
        </p>
      )}
    </section>
  );
}

export function RequestReader({ recordId, search }: { recordId: number; search: AppSearch }) {
  const root = useQuery(recordViewQuery(recordId, [], 0));
  const meta = root.data?.meta;
  const request = useQuery(requestQuery(recordId));
  const row = request.data;
  const issue = row ? requestIssue(row.completeness, row.incompleteReason) : null;
  const info = row?.search ?? undefined;
  const title = info ? searchOperationsSummary(info.operations) : null;
  return (
    <>
      <section className="reader-head">
        <Link
          to="/"
          activeOptions={{ exact: true }}
          search={validateAppSearch({ ...search, pane: 'list' })}
          className="link back"
        >
          <Icon name="left" size={14} /> {search.tab === 'requests' ? '请求列表' : '会话列表'}
        </Link>
        <h1>{title ?? (meta ? meta.model || '未知模型' : '单条请求')}</h1>
        {meta && (
          <p className="facts">
            {title && <span>{meta.model || '未知模型'}</span>}
            <span>{dateTime(meta.received_at)}</span>
            <span className="mono" title={meta.host_request_id}>
              {shortId(meta.host_request_id || '无请求编号', 10)}
            </span>
            <span>
              用户 <b>{meta.user_label || '未知'}</b>
            </span>
            <span>
              令牌 <b>{meta.token_label || '未知'}</b>
            </span>
            {row && cost(row.charge, row.chargeUsd) && (
              <span className="cost" title="网关计费，非上游成本">
                {cost(row.charge, row.chargeUsd)}
              </span>
            )}
            {issue && (
              <span className={`tag ${row?.completeness === 'error' ? 'danger' : 'warn'}`}>
                {issue}
              </span>
            )}
          </p>
        )}
        {info ? (
          <SearchFacts info={info} search={search} />
        ) : (
          row && (
            <p className="note">
              这条请求不是对话格式（例如搜索、图片或音频），不属于任何会话，只能查看原始数据。
            </p>
          )
        )}
      </section>
      <div className="thread">
        {request.isError ? (
          <ErrorState error={request.error} retry={() => void request.refetch()} />
        ) : root.isError ? (
          <ErrorState error={root.error} retry={() => void root.refetch()} />
        ) : (
          <>
            {info && <SearchOutput recordId={recordId} />}
            <h2 className="section-label">原始数据</h2>
            <RawBrowser recordId={recordId} />
          </>
        )}
      </div>
    </>
  );
}
