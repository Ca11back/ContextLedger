import { useInfiniteQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { dateTime } from '../client/format';
import {
  fragmentsQuery,
  interactionMessagesQuery,
  interactionStepsQuery,
  interactionsQuery,
  textQuery,
} from '../client/queries';
import { useSentinel } from '../client/reader-sentinel';
import { type ReadingStart, scrollToReaderItem, useReadingPosition } from '../client/reading';
import { type AppSearch, openAt } from '../client/search';
import { modalOpen } from '../client/shortcuts';
import { buildTranscript } from '../client/transcript';
import {
  type ConversationDetail,
  type InteractionMessage,
  type InteractionSummary,
  sortInteractionMessages,
} from '../conversation-contracts';
import { EmptyState, ErrorState, Loading } from './Feedback';
import { Icon } from './Icon';
import { MaskedMedia } from './Message';
import { MessageMarkdown, SourceToggle } from './MessageMarkdown';
import { RawDrawer } from './RawDrawer';
import { TurnBlock } from './RequestStep';

type OpenRaw = (recordId: number, title: string) => void;
type Branches = Map<number, ConversationDetail['branchesPreview']>;

const messageLabels = {
  user: '用户提问',
  assistant: '最终答复',
  refusal: '拒绝回答',
};

function InteractionText({ message, openRaw }: { message: InteractionMessage; openRaw: OpenRaw }) {
  const client = useQueryClient();
  const [showSource, setShowSource] = useState(false);
  const [reading, setReading] = useState<{
    initial: string | null;
    text: string;
    continuation: string | null;
  } | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string>();
  const { text, continuation } = reading?.initial === message.continuation ? reading : message;
  const { source, verifiedBy } = message;
  const label = message.stage
    ? '阶段性答复'
    : message.partial && message.kind === 'assistant'
      ? '已收到的答复'
      : messageLabels[message.kind];

  const loadText = async () => {
    if (!continuation || loading) return;
    setLoading(true);
    setError(undefined);
    try {
      const chunk = await client.fetchQuery(textQuery(continuation));
      if (chunk.offset !== text.length || chunk.continuation === continuation)
        throw new Error('正文位置已变化，请重新打开会话。');
      setReading({
        initial: message.continuation,
        text: text + chunk.text,
        continuation: chunk.continuation,
      });
    } catch (error) {
      setError(error instanceof Error ? error.message : '读取失败');
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className={`interaction-message interaction-message-${message.kind}`}>
      <div className="message-heading">
        <h3 className="who">
          <Icon name={message.kind === 'user' ? 'human' : 'agent'} size={14} />
          {label}
        </h3>
        {text && (
          <SourceToggle
            pressed={showSource}
            onToggle={() => setShowSource((previous) => !previous)}
          />
        )}
      </div>
      {message.media && <MaskedMedia label={message.media.label} />}
      {text && <MessageMarkdown text={text} source={showSource} />}
      {continuation && (
        <button
          type="button"
          className="link small"
          disabled={loading}
          onClick={() => void loadText()}
        >
          {loading ? '正在载入…' : '继续载入正文'}
        </button>
      )}
      {error && (
        <p className="danger small" role="alert">
          {error}
        </p>
      )}
      {verifiedBy ? (
        <p className="note">正文已由后续请求中的同一条消息核验。</p>
      ) : message.truncated ? (
        <p className="note">网关只记录了这次回复的一部分。</p>
      ) : message.partial ? (
        <p className="note">仅显示已收到的正文，完整内容未能核验。</p>
      ) : null}
      {message.failed && <p className="note">原请求失败。</p>}
      {source && (
        <div className="note">
          <button
            type="button"
            className="link small"
            aria-label={source.requestId ? `查看原请求 ${source.requestId}` : '查看原请求'}
            onClick={() => openRaw(source.recordId, source.requestId)}
          >
            查看原请求
          </button>
          {verifiedBy && (
            <>
              {' · '}
              <button
                type="button"
                className="link small"
                aria-label={
                  verifiedBy.requestId ? `查看补证请求 ${verifiedBy.requestId}` : '查看补证请求'
                }
                onClick={() => openRaw(verifiedBy.recordId, verifiedBy.requestId)}
              >
                查看补证请求
              </button>
            </>
          )}
        </div>
      )}
    </div>
  );
}

function InteractionSteps({
  id,
  summary,
  anchor,
  search,
  branches,
  openRaw,
}: {
  id: number;
  summary: InteractionSummary;
  anchor?: number;
  search: AppSearch;
  branches: Branches;
  openRaw: OpenRaw;
}) {
  const [fromBeginning, setFromBeginning] = useState(false);
  const start = fromBeginning ? undefined : anchor;
  const query = useInfiniteQuery(interactionStepsQuery(id, summary.id, start));
  const turns = useMemo(
    () => buildTranscript(query.data?.pages.flatMap((page) => page.fragments) ?? []),
    [query.data],
  );
  return (
    <div className="interaction-steps">
      {anchor !== undefined && anchor !== summary.firstTurn && (
        <button
          type="button"
          className="link small step-start"
          onClick={() => setFromBeginning(!fromBeginning)}
        >
          {fromBeginning ? '回到已定位请求' : '从第一个请求步骤查看'}
        </button>
      )}
      {query.isPending ? (
        <Loading label="正在载入执行过程…" />
      ) : query.isError && !query.data ? (
        <ErrorState error={query.error} retry={() => void query.refetch()} />
      ) : (
        <>
          {turns.map((view, index) => (
            <TurnBlock
              key={view.turn.turnIndex}
              view={view}
              anchored={view.turn.turnIndex === start}
              openRaw={openRaw}
              spurs={branches.get(view.turn.turnIndex) ?? []}
              search={search}
              streamOpen={query.hasNextPage && index === turns.length - 1}
            />
          ))}
          {query.hasNextPage && (
            <button
              type="button"
              className="link small load-more"
              disabled={query.isFetching}
              onClick={() => void query.fetchNextPage({ cancelRefetch: false })}
            >
              {query.isFetchingNextPage
                ? '正在载入请求记录…'
                : query.isFetchNextPageError
                  ? '重试载入请求记录'
                  : '继续载入请求记录'}
            </button>
          )}
        </>
      )}
    </div>
  );
}

export function InteractionCard({
  id,
  summary,
  anchor,
  latest,
  search,
  branches,
  openRaw,
}: {
  id: number;
  summary: InteractionSummary;
  anchor?: number;
  latest?: boolean;
  search: AppSearch;
  branches: Branches;
  openRaw: OpenRaw;
}) {
  const [processOpen, setProcessOpen] = useState(anchor !== undefined);
  const [messagePagesOpen, setMessagePagesOpen] = useState(false);
  const node = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    const target = node.current;
    const box = target?.closest<HTMLElement>('.transcript-scroll');
    if (latest && target && box) scrollToReaderItem(box, target);
  }, [latest]);
  const pages = useInfiniteQuery({
    ...interactionMessagesQuery(id, summary.id, summary.messageCursor),
    enabled: messagePagesOpen && summary.messageCursor !== null,
  });
  const messages = useMemo(() => {
    const unique = new Map(summary.messages.map((message) => [message.id, message]));
    for (const page of pages.data?.pages ?? [])
      for (const message of page.messages)
        if (!unique.has(message.id)) unique.set(message.id, message);
    return sortInteractionMessages([...unique.values()]);
  }, [pages.data, summary.messages]);
  // A later user supplement must stay after an earlier recorded answer.
  const firstReply = messages.findIndex((message) => message.kind !== 'user');
  const split = firstReply < 0 ? messages.length : firstReply;
  const moreMessages = summary.messageCursor !== null && (!pages.data || pages.hasNextPage);
  const loadMessages = () => {
    if (!messagePagesOpen) setMessagePagesOpen(true);
    else if (!pages.data) void pages.refetch();
    else void pages.fetchNextPage({ cancelRefetch: false });
  };

  return (
    <article
      ref={node}
      className={`interaction${anchor === undefined && !latest ? '' : ' interaction-target'}`}
    >
      <header className="interaction-head">
        <h2>
          <span className="sr-only">交互时间 </span>
          <time dateTime={new Date(summary.firstAt).toISOString()}>
            {dateTime(summary.firstAt)}
          </time>
        </h2>
      </header>
      {(split > 0 || moreMessages) && (
        <div className="interaction-reading">
          {messages.slice(0, split).map((message) => (
            <InteractionText key={message.id} message={message} openRaw={openRaw} />
          ))}
          {moreMessages && (
            <button
              type="button"
              className="link small"
              disabled={pages.isFetching}
              onClick={loadMessages}
            >
              {pages.isFetching
                ? '正在载入发言…'
                : pages.isError
                  ? '重试载入发言'
                  : '载入同一交互的更多发言'}
            </button>
          )}
        </div>
      )}
      <details
        className="interaction-process"
        open={processOpen}
        onToggle={(event) => setProcessOpen(event.currentTarget.open)}
      >
        <summary>
          <Icon name="down" size={14} />
          <span>执行过程</span>
          <span className="interaction-count">{summary.stepCount.toLocaleString()} 条请求</span>
        </summary>
        {processOpen && (
          <InteractionSteps
            id={id}
            summary={summary}
            anchor={anchor}
            search={search}
            branches={branches}
            openRaw={openRaw}
          />
        )}
      </details>
      <div className="interaction-reading">
        {messages.slice(split).map((message) => (
          <InteractionText key={message.id} message={message} openRaw={openRaw} />
        ))}
        {firstReply < 0 && (
          <p className="interaction-no-reply">
            未见最终答复
            {summary.failed && <span className="tag danger">最新请求失败</span>}
          </p>
        )}
        {firstReply >= 0 && summary.failed && !messages.some((message) => message.failed) && (
          <p className="interaction-no-reply">
            <span className="tag danger">最新请求失败</span>
          </p>
        )}
      </div>
    </article>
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
  openRaw: OpenRaw;
  search: AppSearch;
}) {
  const query = useInfiniteQuery(fragmentsQuery(id));
  const all = useMemo(
    () => buildTranscript(query.data?.pages.flatMap((page) => page.fragments) ?? []),
    [query.data],
  );
  const turns = all.filter((view) => view.turn.turnIndex <= until);
  const more = query.hasNextPage && (all.at(-1)?.turn.turnIndex ?? 0) <= until;
  if (query.isPending) return <Loading label="正在载入继承的请求…" />;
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
      {more && (
        <button
          type="button"
          className="link small load-more"
          disabled={query.isFetching}
          onClick={() => void query.fetchNextPage({ cancelRefetch: false })}
        >
          {query.isFetchingNextPage
            ? '正在载入…'
            : query.isFetchNextPageError
              ? '重试载入继承的内容'
              : '继续载入继承的内容'}
        </button>
      )}
    </div>
  );
}

function InheritedSteps({
  source,
  search,
  openRaw,
}: {
  source: NonNullable<ConversationDetail['forkedFrom']>;
  search: AppSearch;
  openRaw: OpenRaw;
}) {
  const [open, setOpen] = useState(false);
  if (source.removed) return <p className="inherited">分支来源会话已被容量清理删除。</p>;
  return (
    <div className="inherited-wrap">
      <div className="inherited">
        <span>
          承接会话 #{source.id} 的前 {source.turn} 条请求
        </span>
        <Link
          to="/"
          activeOptions={{ exact: true }}
          search={openAt(search, source.id, source.turn)}
          className="link small"
        >
          打开来源会话
        </Link>
      </div>
      <details open={open} onToggle={(event) => setOpen(event.currentTarget.open)}>
        <summary className="link small">查看继承的请求</summary>
        {open && (
          <InheritedBody id={source.id} until={source.turn} openRaw={openRaw} search={search} />
        )}
      </details>
    </div>
  );
}

export function InteractionTranscript({
  detail,
  start,
  search,
  windowKey,
}: {
  detail: ConversationDetail;
  start: ReadingStart;
  search: AppSearch;
  windowKey: string;
}) {
  const id = detail.conversation.id;
  const query = useInfiniteQuery(interactionsQuery(id, start, windowKey));
  const { ref: threadRef, scroller, release } = useReadingPosition();
  const [raw, setRaw] = useState<{ recordId: number; title: string } | null>(null);
  const openRaw = useCallback<OpenRaw>((recordId, title) => setRaw({ recordId, title }), []);
  const closeRaw = useCallback(() => setRaw(null), []);
  const { fetchNextPage, fetchPreviousPage } = query;
  const loadPrevious = useCallback(
    () => void fetchPreviousPage({ cancelRefetch: false }),
    [fetchPreviousPage],
  );
  const loadNext = useCallback(() => void fetchNextPage({ cancelRefetch: false }), [fetchNextPage]);
  const canLoadPrevious = query.hasPreviousPage && !query.isFetching;
  const canLoadNext = query.hasNextPage && !query.isFetching;
  const top = useSentinel({
    enabled: canLoadPrevious && !query.isFetchPreviousPageError,
    load: loadPrevious,
    root: scroller,
    direction: 'up',
  });
  const bottom = useSentinel({
    enabled: canLoadNext && !query.isFetchNextPageError,
    load: loadNext,
    root: scroller,
    direction: 'down',
  });

  useEffect(() => {
    if (!scroller) return;
    const onKey = (event: KeyboardEvent) => {
      if (
        (event.key !== '[' && event.key !== ']') ||
        event.defaultPrevented ||
        event.isComposing ||
        event.metaKey ||
        event.ctrlKey ||
        event.altKey ||
        modalOpen() ||
        (event.target instanceof Element &&
          event.target.closest('input, textarea, select, [contenteditable]'))
      )
        return;
      const nodes = [...scroller.querySelectorAll<HTMLElement>('.interaction')];
      const line = scroller.getBoundingClientRect().top + 14;
      const beyond = nodes.findIndex((node) => node.getBoundingClientRect().top > line);
      const current = (beyond === -1 ? nodes.length : beyond) - 1;
      const next = nodes[current + (event.key === ']' ? 1 : -1)];
      if (next) {
        event.preventDefault();
        release();
        // Force the destination to take its actual size before calculating the scroll offset.
        next.style.contentVisibility = 'visible';
        scrollToReaderItem(scroller, next);
        next.style.contentVisibility = '';
      } else if (event.key === '[' && canLoadPrevious) loadPrevious();
      else if (event.key === ']' && canLoadNext) loadNext();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [scroller, release, canLoadPrevious, loadPrevious, canLoadNext, loadNext]);

  const branches = useMemo(() => {
    const map: Branches = new Map();
    for (const branch of detail.branchesPreview) {
      if (branch.atTurn !== null)
        map.set(branch.atTurn, [...(map.get(branch.atTurn) ?? []), branch]);
    }
    return map;
  }, [detail.branchesPreview]);
  const interactions = query.data?.pages.flatMap((page) => page.interactions) ?? [];
  const anchor = query.data?.pages.find((page) => page.anchor)?.anchor;
  const latest =
    start.kind === 'tail' ? query.data?.pages.at(-1)?.interactions.at(-1)?.id : undefined;

  return (
    <>
      {/* biome-ignore lint/a11y/noNoninteractiveTabindex: The independently scrollable reader needs keyboard focus. */}
      <section className="transcript-scroll" aria-label="会话正文" tabIndex={0}>
        <div className="thread interaction-thread" ref={threadRef}>
          {query.hasPreviousPage && (
            <div className="sentinel interaction-pager" ref={top}>
              <button
                type="button"
                className="ghost small"
                disabled={query.isFetching}
                onClick={loadPrevious}
              >
                {query.isFetchingPreviousPage
                  ? '正在载入更早的交互…'
                  : query.isFetchPreviousPageError
                    ? '重试载入更早的交互'
                    : '载入更早的交互'}
              </button>
            </div>
          )}
          {query.data && !query.hasPreviousPage && detail.forkedFrom && (
            <InheritedSteps source={detail.forkedFrom} search={search} openRaw={openRaw} />
          )}
          {query.isPending ? (
            <Loading label="正在载入会话交互…" />
          ) : query.isError && !query.data ? (
            <ErrorState error={query.error} retry={() => void query.refetch()} />
          ) : interactions.length === 0 ? (
            <EmptyState title="这段会话没有保留的记录" />
          ) : (
            interactions.map((summary) => (
              <InteractionCard
                key={summary.id}
                id={id}
                summary={summary}
                anchor={anchor?.interactionId === summary.id ? anchor.turnIndex : undefined}
                latest={summary.id === latest}
                search={search}
                branches={branches}
                openRaw={openRaw}
              />
            ))
          )}
          {query.hasNextPage && (
            <div className="sentinel interaction-pager" ref={bottom}>
              <button
                type="button"
                className="ghost small"
                disabled={query.isFetching}
                onClick={loadNext}
              >
                {query.isFetchingNextPage
                  ? '正在载入后面的交互…'
                  : query.isFetchNextPageError
                    ? '重试载入后面的交互'
                    : '载入后面的交互'}
              </button>
            </div>
          )}
        </div>
      </section>
      {raw && <RawDrawer recordId={raw.recordId} title={raw.title} close={closeRaw} />}
    </>
  );
}
