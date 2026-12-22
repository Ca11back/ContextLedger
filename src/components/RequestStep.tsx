import { Link } from '@tanstack/react-router';
import { useId, useLayoutEffect, useRef, useState } from 'react';
import {
  cacheHit,
  clock,
  count,
  dateTime,
  duration,
  exactTokens,
  formatTokens,
  requestCostLabel,
  tokens,
} from '../client/format';
import { scrollToReaderItem } from '../client/reading';
import { type AppSearch, openAt } from '../client/search';
import type { MessageView, TurnView } from '../client/transcript';
import type { TurnSummary } from '../conversation-contracts';
import { Attachments } from './Attachments';
import { GatewayLogDetails } from './GatewayLogDetails';
import { LeadingHistory, MessageList } from './Message';
import { RequestBadges } from './RequestBadges';
import { RequestModel, thinkingLabel } from './RequestModel';

const resetText = {
  window_changed: '上下文在这里发生了变化（客户端换了上下文窗口，常见于压缩）',
  no_prefix: '上下文在这里发生了变化（无法和前面的内容对上）',
} as const;

export function TurnMetadata({ turn }: { turn: TurnSummary }) {
  const [copied, setCopied] = useState(false);
  const turnCache = cacheHit(turn.cacheReadTokens, turn.inputTotalTokens);
  return (
    <>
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
        <dt>请求模型</dt>
        <dd>{turn.model || '未知模型'}</dd>
        {turn.thinking?.upstreamModel && (
          <>
            <dt>上游模型</dt>
            <dd>{turn.thinking.upstreamModel}</dd>
          </>
        )}
        <dt>思考配置</dt>
        <dd>{thinkingLabel(turn.thinking) || '未记录'}</dd>
        {turn.thinking?.reasoningTokens !== undefined && (
          <>
            <dt>推理用量</dt>
            <dd>{count(turn.thinking.reasoningTokens)} Token</dd>
          </>
        )}
        <dt>请求开始</dt>
        <dd>
          {turn.timeSource === 'started' && turn.auditAt !== undefined
            ? dateTime(turn.auditAt)
            : '未知'}
        </dd>
        <dt>收录时间</dt>
        <dd>{dateTime(turn.receivedAt)}</dd>
        <dt>输入 / 输出</dt>
        <dd
          title={`${exactTokens(turn.inputTokens) ?? '未知'} → ${exactTokens(turn.outputTokens) ?? '未知'} Token`}
        >
          {tokens(turn.inputTokens, turn.outputTokens)}
        </dd>
        <dt>耗时</dt>
        <dd>{duration(turn.durationMs)}</dd>
        <dt>费用</dt>
        <dd className="cost">{requestCostLabel(turn.charge, turn.chargeUsd)}</dd>
        {turnCache && (
          <>
            <dt>输入缓存</dt>
            <dd>
              <span title={exactTokens(turn.cacheReadTokens)}>{turnCache}</span>
              {turn.cacheWriteTokens != null && (
                <span title={exactTokens(turn.cacheWriteTokens)}>
                  {' · 写入 '}
                  {formatTokens(turn.cacheWriteTokens)} Token
                </span>
              )}
              {turn.inputTotalTokens != null && (
                <span title={exactTokens(turn.inputTotalTokens)}>
                  {' · 总输入 '}
                  {formatTokens(turn.inputTotalTokens)} Token
                </span>
              )}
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
      {turn.media && <Attachments recordId={turn.recordId} folded />}
      <GatewayLogDetails recordId={turn.recordId} />
    </>
  );
}

export function TurnBlock({
  view,
  anchored,
  openRaw,
  spurs,
  search,
  streamOpen = false,
  process = false,
}: {
  view: TurnView;
  anchored: boolean;
  openRaw: (recordId: number, title: string) => void;
  spurs: { id: number; title: string }[];
  search: AppSearch;
  /** The fragments stream may still continue this turn (last turn received, more pages). */
  streamOpen?: boolean;
  /** Execution projection; the request ledger holds input and metadata. */
  process?: boolean;
}) {
  const { turn } = view;
  // Only the last message received can still get its first chunks; the stream is ordered.
  const pendingId = streamOpen ? view.messages.at(-1)?.messageId : undefined;
  const environment: MessageView[] = [];
  const carried: MessageView[] = [];
  const own: MessageView[] = [];
  for (const message of view.messages) {
    if (message.kind === 'context' && message.name === 'environment_context') {
      environment.push(message);
    } else if (message.leadingHistory) {
      carried.push(message);
    } else {
      own.push(message);
    }
  }
  const contentId = useId();
  const node = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    const turn = node.current;
    const box = turn?.closest<HTMLElement>('.transcript-scroll');
    if (anchored && turn && box) {
      // The anchor can arrive after the user has started editing the list filters.
      if (!document.activeElement?.closest('[data-editing-conversation-filters]')) {
        turn.focus({ preventScroll: true });
      }
      scrollToReaderItem(box, turn);
    }
  }, [anchored]);
  // Failed and superseded attempts fold to their head; the next turn usually resends their
  // content. null = default (expanded only when this turn is the search hit).
  const foldable = turn.failed || turn.superseded === true;
  const [toggled, setToggled] = useState<boolean | null>(null);
  const expanded = !foldable || (toggled ?? anchored);
  return (
    <>
      {view.reset && (
        <div className="reset" role="note">
          {resetText[view.reset]}
        </div>
      )}
      <article
        ref={node}
        className={`turn${anchored ? ' anchored' : ''}${turn.superseded ? ' superseded' : ''}${expanded ? '' : ' collapsed'}`}
        aria-label={`请求步骤 ${turn.turnIndex}${anchored ? '，已定位' : ''}`}
        tabIndex={anchored ? -1 : undefined}
      >
        <div className="rail" aria-hidden="true">
          <span className="node">{turn.turnIndex}</span>
        </div>
        <div className="turn-body">
          <div className="turn-head">
            <strong className="turn-label">请求步骤 {turn.turnIndex}</strong>
            {anchored && <span className="found">已定位</span>}
            <span>{clock(turn.auditAt ?? turn.receivedAt)}</span>
            <RequestModel model={turn.model} thinking={turn.thinking} />
            <span className="cost" title="归档中的网关计费">
              {requestCostLabel(turn.charge, turn.chargeUsd)}
            </span>
            {turn.retryOf ? <span className="tag quiet">重试请求步骤 {turn.retryOf}</span> : null}
            <RequestBadges request={turn} />
            {turn.superseded && !expanded && <span className="tag quiet">已被重试取代</span>}
            {process && anchored && turn.requestId && (
              <span className="step-request-id mono">{turn.requestId}</span>
            )}
            {foldable && (
              <button
                type="button"
                className="link small"
                aria-expanded={expanded}
                aria-controls={expanded ? contentId : undefined}
                onClick={() => setToggled(!expanded)}
              >
                {expanded ? '收起' : '展开'}
              </button>
            )}
            <button
              type="button"
              className="link raw-link"
              onClick={() => openRaw(turn.recordId, `请求步骤 ${turn.turnIndex} 的原始数据`)}
            >
              原始数据
            </button>
            {!process && (
              <details className="turn-details" open={anchored || undefined}>
                <summary>请求详情</summary>
                <TurnMetadata turn={turn} />
                {environment.length > 0 && (
                  <MessageList messages={environment} pendingId={pendingId} search={search} />
                )}
              </details>
            )}
          </div>
          {process && <GatewayLogDetails recordId={turn.recordId} />}
          {expanded && (
            <div className="turn-content" id={contentId}>
              {carried.length > 0 && (
                <LeadingHistory
                  messages={carried}
                  label={view.reset ? '变化后的上下文' : '首条请求携带的历史'}
                  pendingId={pendingId}
                  search={search}
                />
              )}
              <MessageList messages={own} pendingId={pendingId} search={search} />
              {turn.partial && !turn.stopReason && (
                <p className="note">未确认回复正常结束，可能发生了流中断。</p>
              )}
              {turn.truncated && <p className="note">网关只记录了这次回复的一部分。</p>}
              {turn.superseded ? (
                <p className="note">
                  {turn.failed ? '这次请求失败，' : ''}
                  客户端在后面用同样的内容重试了。
                </p>
              ) : (
                !process &&
                turn.failed &&
                own.every((message) => message.side === 'input') && (
                  <p className="note">这次请求失败，记录里没有回复内容。详情见原始数据。</p>
                )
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
