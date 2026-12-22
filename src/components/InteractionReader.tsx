import { useInfiniteQuery, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import {
  useCallback,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import type { BodySearchHit } from '../body-search-contracts';
import { archivedCostLabel, dateTime } from '../client/format';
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
  type InteractionInputContext,
  type InteractionMessage,
  type InteractionSummary,
  sortInteractionMessages,
} from '../conversation-contracts';
import { InlineAttachments } from './AttachmentGallery';
import { Highlight, SearchSelection } from './BodySearch';
import { EmptyState, ErrorState, Loading } from './Feedback';
import { Icon } from './Icon';
import { InteractionRequests } from './InteractionRequests';
import { MessageMarkdown, SourceToggle } from './MessageMarkdown';
import { RawDrawer } from './RawDrawer';
import { RequestModel } from './RequestModel';
import { TurnBlock } from './RequestStep';

type OpenRaw = (recordId: number, title: string) => void;
type Branches = Map<number, ConversationDetail['branchesPreview']>;

const messageLabels = {
  user: '用户提问',
  assistant: '最终答复',
  refusal: '拒绝回答',
};

function useContinuedText(
  initialText: string,
  initialContinuation: string | null,
  messageId?: string,
) {
  const client = useQueryClient();
  const [reading, setReading] = useState<{
    initial: string | null;
    text: string;
    continuation: string | null;
  } | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string>();
  const { text, continuation } =
    reading?.initial === initialContinuation
      ? reading
      : { text: initialText, continuation: initialContinuation };

  const loadText = async () => {
    if (!continuation || loading) return;
    setLoading(true);
    setError(undefined);
    try {
      const chunk = await client.fetchQuery(textQuery(continuation));
      if (
        chunk.offset !== text.length ||
        chunk.continuation === continuation ||
        (messageId !== undefined && chunk.messageId !== messageId)
      )
        throw new Error('正文位置已变化，请重新打开会话。');
      setReading({
        initial: initialContinuation,
        text: text + chunk.text,
        continuation: chunk.continuation,
      });
    } catch (error) {
      setError(error instanceof Error ? error.message : '读取失败');
    } finally {
      setLoading(false);
    }
  };
  return { text, continuation, loading, error, loadText };
}

function TextContinuation({
  continuation,
  loading,
  error,
  loadText,
}: ReturnType<typeof useContinuedText>) {
  return (
    <>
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
    </>
  );
}

function ContextText({
  text,
  continuation,
  messageId,
}: {
  text: string;
  continuation: string | null;
  messageId: string;
}) {
  const reader = useContinuedText(text, continuation, messageId);
  return (
    <>
      <pre className="text mono-block">
        <code>{reader.text}</code>
      </pre>
      <TextContinuation {...reader} />
    </>
  );
}

function ContextEntry({ context }: { context: InteractionInputContext }) {
  const query = useQuery(textQuery(context.continuation));
  return (
    <div className="interaction-context-entry">
      <p className="who">{context.label}</p>
      {query.isPending ? (
        <Loading label={`正在载入${context.label}…`} />
      ) : query.isError && !query.data ? (
        <ErrorState error={query.error} retry={() => void query.refetch()} />
      ) : query.data?.messageId === context.id && query.data.offset === 0 ? (
        <ContextText
          key={context.continuation}
          messageId={context.id}
          text={query.data.text}
          continuation={query.data.continuation}
        />
      ) : (
        <p className="danger small" role="alert">
          输入上下文位置已变化，请重新打开会话。
        </p>
      )}
    </div>
  );
}

function InputContext({
  context,
  more,
  openRaw,
}: {
  context: InteractionInputContext[];
  more?: boolean;
  openRaw: OpenRaw;
}) {
  const [open, setOpen] = useState(false);
  const source = context[0]?.source;
  if (!source) return null;
  const sourceLabel = `请求 ${source.turnIndex}`;

  return (
    <details
      className="interaction-context"
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <summary className="context-summary">
        <Icon name="down" size={13} />
        <span>输入上下文</span>
        <span className="context-source">{sourceLabel}</span>
      </summary>
      {open && (
        <div className="interaction-context-body">
          {context.map((item) => (
            <ContextEntry key={item.id} context={item} />
          ))}
          <button
            type="button"
            className="link small"
            onClick={() => openRaw(source.recordId, `${sourceLabel}的原始数据`)}
          >
            {more ? '在原始数据中查看其余上下文' : `查看${sourceLabel}的原始数据`}
          </button>
        </div>
      )}
    </details>
  );
}

function MatchedMessage({ hit, message }: { hit: BodySearchHit; message: InteractionMessage }) {
  const target = useRef<HTMLDivElement>(null);
  const needsWindow = hit.excerpt.matchEnd > message.text.length;
  const windowText = useQuery({
    ...textQuery(hit.textContinuation),
    enabled: needsWindow,
  });
  const start = needsWindow ? hit.excerpt.start : 0;
  const matchedText = needsWindow ? windowText.data?.text : message.text;
  const stale =
    (needsWindow &&
      windowText.data &&
      (windowText.data.messageId !== message.id || windowText.data.offset !== start)) ||
    (matchedText !== undefined &&
      matchedText.slice(hit.excerpt.matchStart - start, hit.excerpt.matchEnd - start) !==
        hit.excerpt.text.slice(
          hit.excerpt.matchStart - hit.excerpt.start,
          hit.excerpt.matchEnd - hit.excerpt.start,
        ));
  useLayoutEffect(() => {
    if (!target.current || matchedText === undefined) return;
    const box = target.current.closest<HTMLElement>('.transcript-scroll');
    const mark = target.current.querySelector('mark');
    if (box) scrollToReaderItem(box, mark ?? target.current);
  }, [matchedText]);

  return (
    <div ref={target} className="matched-message">
      {stale || windowText.isError ? (
        <p className="note">匹配位置已变化，请重新搜索。</p>
      ) : matchedText === undefined ? (
        <Loading label="正在定位正文…" />
      ) : (
        <p>
          {start > 0 ? '…' : ''}
          <Highlight excerpt={{ ...hit.excerpt, text: matchedText, start }} />
          {(needsWindow ? windowText.data?.continuation : message.continuation) ? '…' : ''}
        </p>
      )}
    </div>
  );
}

function InteractionText({
  message,
  openRaw,
  hit,
}: {
  message: InteractionMessage;
  openRaw: OpenRaw;
  hit?: BodySearchHit;
}) {
  const [readingFromStart, setReadingFromStart] = useState<BodySearchHit>();
  const highlight = hit && hit !== readingFromStart;
  const target = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const node = target.current;
    const box = node?.closest<HTMLElement>('.transcript-scroll');
    if (node && box && readingFromStart && readingFromStart === hit) scrollToReaderItem(box, node);
  }, [readingFromStart, hit]);
  const [showSource, setShowSource] = useState(false);
  const reader = useContinuedText(message.text, message.continuation);
  const { text } = reader;
  const { source, verifiedBy } = message;
  const contexts = message.kind === 'user' ? message.inputContext : undefined;
  const label = message.stage
    ? '阶段性答复'
    : message.partial && message.kind === 'assistant'
      ? '已收到的答复'
      : messageLabels[message.kind];
  return (
    <>
      {contexts && (
        <InputContext context={contexts} more={message.inputContextMore} openRaw={openRaw} />
      )}
      <div ref={target} className={`interaction-message interaction-message-${message.kind}`}>
        <div className="message-heading">
          <h3 className="who">
            <Icon name={message.kind === 'user' ? 'human' : 'agent'} size={14} />
            {label}
          </h3>
          {message.kind !== 'user' && (
            <RequestModel model={message.model} thinking={message.thinking} />
          )}
          {hit && (
            <button
              className="link small"
              type="button"
              onClick={() => setReadingFromStart(highlight ? hit : undefined)}
            >
              {highlight ? '从头阅读' : '回到匹配处'}
            </button>
          )}
          {!highlight && text && (
            <SourceToggle
              pressed={showSource}
              onToggle={() => setShowSource((previous) => !previous)}
            />
          )}
        </div>
        {hit && highlight ? (
          <MatchedMessage key={hit.excerpt.matchStart} hit={hit} message={message} />
        ) : (
          <>
            {text && <MessageMarkdown text={text} source={showSource} />}
            <TextContinuation {...reader} />
          </>
        )}
        {message.media && (
          <InlineAttachments key={message.id} messageId={message.id} label={message.media.label} />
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
    </>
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
  const visible = turns.filter(
    ({ turn, messages, reset }) =>
      messages.length > 0 ||
      turn.failed ||
      turn.partial ||
      turn.superseded ||
      turn.retryOf != null ||
      turn.truncated ||
      reset !== null ||
      turn.turnIndex === start ||
      branches.has(turn.turnIndex),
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
          {visible.map((view) => (
            <TurnBlock
              key={view.turn.turnIndex}
              view={view}
              anchored={view.turn.turnIndex === start}
              openRaw={openRaw}
              spurs={branches.get(view.turn.turnIndex) ?? []}
              search={search}
              streamOpen={query.hasNextPage && view === turns.at(-1)}
              process
            />
          ))}
          {visible.length === 0 && !query.hasNextPage && <p className="note">未记录执行步骤。</p>}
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
  focused,
  latest,
  search,
  branches,
  openRaw,
}: {
  id: number;
  summary: InteractionSummary;
  anchor?: number;
  focused?: boolean;
  latest?: boolean;
  search: AppSearch;
  branches: Branches;
  openRaw: OpenRaw;
}) {
  const selection = useContext(SearchSelection);
  const hit =
    focused &&
    selection.hit?.conversationId === id &&
    selection.hit.interactionId === summary.id &&
    selection.hit.turnIndex === search.t
      ? selection.hit
      : undefined;
  const needsMessage = hit && !summary.messages.some((m) => m.id === hit.messageId);
  // Fetch the signed page containing the hit, without advancing the normal pagination cursor.
  const pinned = useInfiniteQuery({
    ...interactionMessagesQuery(id, summary.id, hit?.messageCursor ?? null),
    enabled: !!(needsMessage && hit.messageCursor),
  });
  const pinnedMessage = needsMessage
    ? pinned.data?.pages[0]?.messages.find((m) => m.id === hit.messageId)
    : undefined;
  const [processOpen, setProcessOpen] = useState(anchor !== undefined);
  const [requestsOpen, setRequestsOpen] = useState(false);
  const [messagePagesOpen, setMessagePagesOpen] = useState(false);
  const node = useRef<HTMLElement>(null);
  const requestsId = useId();
  useLayoutEffect(() => {
    const target = node.current;
    const box = target?.closest<HTMLElement>('.transcript-scroll');
    if ((latest || focused) && target && box) {
      if (focused && !document.activeElement?.closest('[data-editing-conversation-filters]'))
        target.querySelector('h2')?.focus({ preventScroll: true });
      if (!hit) scrollToReaderItem(box, target);
    }
  }, [focused, latest, hit]);
  const pages = useInfiniteQuery({
    ...interactionMessagesQuery(id, summary.id, summary.messageCursor),
    enabled: messagePagesOpen && summary.messageCursor !== null,
  });
  const messages = useMemo(() => {
    const unique = new Map(summary.messages.map((message) => [message.id, message]));
    for (const page of pages.data?.pages ?? [])
      for (const message of page.messages)
        if (!unique.has(message.id)) unique.set(message.id, message);
    if (pinnedMessage) unique.set(pinnedMessage.id, pinnedMessage);
    return sortInteractionMessages([...unique.values()]);
  }, [pages.data, summary.messages, pinnedMessage]);
  // A later user supplement must stay after an earlier recorded answer.
  const firstReply = messages.findIndex((message) => message.kind !== 'user');
  const split = firstReply < 0 ? messages.length : firstReply;
  const moreMessages = summary.messageCursor !== null && (!pages.data || pages.hasNextPage);
  const loadMessages = () => {
    if (!messagePagesOpen) setMessagePagesOpen(true);
    else if (!pages.data) void pages.refetch();
    else void pages.fetchNextPage({ cancelRefetch: false });
  };

  const hasProcess =
    summary.hasProcess ||
    [...branches.values()].some((items) =>
      items.some((branch) => branch.interactionId === summary.id),
    );
  const steps = (
    <InteractionSteps
      id={id}
      summary={summary}
      anchor={anchor}
      search={search}
      branches={branches}
      openRaw={openRaw}
    />
  );

  return (
    <article
      ref={node}
      className={`interaction${anchor === undefined && !focused && !latest ? '' : ' interaction-target'}`}
    >
      <header className="interaction-head">
        <div className="interaction-head-row">
          <h2 tabIndex={focused ? -1 : undefined}>
            <span className="sr-only">交互时间 </span>
            <time dateTime={new Date(summary.firstAt).toISOString()}>
              {dateTime(summary.firstAt)}
            </time>
          </h2>
          {summary.archivedCost && (
            <span
              className="cost interaction-cost"
              title="仅汇总本轮已收录请求的费用，含已确认关联的搜索"
            >
              本轮 {archivedCostLabel(summary.archivedCost)}
            </span>
          )}
          <button
            type="button"
            className="interaction-count"
            aria-expanded={requestsOpen}
            aria-controls={requestsId}
            onClick={() => setRequestsOpen((previous) => !previous)}
          >
            <Icon name="down" size={13} />
            {summary.stepCount.toLocaleString()} 条请求
          </button>
        </div>
        <div id={requestsId} className="interaction-requests" hidden={!requestsOpen}>
          {requestsOpen && (
            <InteractionRequests
              id={id}
              interaction={summary.id}
              search={search}
              openRaw={openRaw}
            />
          )}
        </div>
      </header>
      {needsMessage &&
        !pinnedMessage &&
        (hit.messageCursor && pinned.isPending ? (
          <Loading label="正在定位发言…" />
        ) : (
          <p className="note">未能定位匹配发言，请重新搜索。</p>
        ))}
      {(split > 0 || moreMessages) && (
        <div className="interaction-reading">
          {messages.slice(0, split).map((message) => (
            <InteractionText
              hit={hit?.messageId === message.id ? hit : undefined}
              key={message.id}
              message={message}
              openRaw={openRaw}
            />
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
      {hasProcess ? (
        <details
          className="interaction-process"
          open={processOpen}
          onToggle={(event) => setProcessOpen(event.currentTarget.open)}
        >
          <summary>
            <Icon name="down" size={14} />
            <span>执行过程</span>
          </summary>
          {processOpen && steps}
        </details>
      ) : anchor !== undefined ? (
        steps
      ) : null}
      <div className="interaction-reading">
        {messages.slice(split).map((message) => (
          <InteractionText
            hit={hit?.messageId === message.id ? hit : undefined}
            key={message.id}
            message={message}
            openRaw={openRaw}
          />
        ))}
        {summary.partial && <p className="note">最新请求的回复不完整，可展开执行过程查看。</p>}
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

export function useInteractionWindow(id: number, start: ReadingStart, windowKey: string) {
  return useInfiniteQuery(interactionsQuery(id, start, windowKey));
}

export function InteractionTranscript({
  detail,
  start,
  search,
  query,
}: {
  detail: ConversationDetail;
  start: ReadingStart;
  search: AppSearch;
  query: ReturnType<typeof useInteractionWindow>;
}) {
  const id = detail.conversation.id;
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
  const focusInteraction = search.focus === 'interaction';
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
                anchor={
                  !focusInteraction && anchor?.interactionId === summary.id
                    ? anchor.turnIndex
                    : undefined
                }
                focused={focusInteraction && anchor?.interactionId === summary.id}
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
