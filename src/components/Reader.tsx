import { useQuery } from '@tanstack/react-query';
import { CatchBoundary, Link } from '@tanstack/react-router';
import { lazy, type ReactNode, Suspense, useId, useLayoutEffect, useRef, useState } from 'react';
import {
  archivedCostLabel,
  count,
  dateTime,
  dateTimeRange,
  duration,
  exactTokens,
  formatTokens,
  hitRate,
  requestCostLabel,
  searchOperationsSummary,
  shortId,
} from '../client/format';
import { conversationQuery, recordViewQuery, requestQuery } from '../client/queries';
import { initialStart, type ReadingStart } from '../client/reading';
import { type AppSearch, openAt } from '../client/search';
import type { ConversationDetail, RequestRow } from '../conversation-contracts';
import { ConversationAttachments, OpenAttachments } from './AttachmentGallery';
import { ErrorState, Loading } from './Feedback';
import { GatewayLogDetails } from './GatewayLogDetails';
import { Icon } from './Icon';
import { InteractionTranscript, useInteractionWindow } from './InteractionReader';
import { ModelUsage } from './ModelUsage';
import { RawBrowser } from './RawDrawer';
import { RequestBadges } from './RequestBadges';
import { thinkingLabel } from './RequestModel';
import { SearchOperations } from './Search';

const ConversationActivity = lazy(() => import('./ConversationActivity'));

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
  const user = c.user || '未知用户';
  const token = c.token || '未知 Key';
  const [showModels, setShowModels] = useState(false);
  const missing = c.models.includes('');
  const knownModels = c.modelCount - Number(missing);
  const names =
    knownModels > 1 ? `${count(knownModels)} 个模型` : c.models.find(Boolean) || '未知模型';
  const modelLabel = missing && knownModels ? `${names} · 另有未知` : names;
  return (
    <header className="reader-head conversation-head">
      <div className="conversation-heading">
        <h1 title={title}>{title}</h1>
        {controls}
      </div>
      <div className="conversation-summary">
        <p className="conversation-byline">
          <span title={user}>
            <Icon name="human" size={14} />
            <span>{user}</span>
          </span>
          <span title={token}>
            <Icon name="key" size={14} />
            <span>{token}</span>
          </span>
          <button
            type="button"
            className="model-trigger"
            aria-haspopup="dialog"
            title={`${modelLabel} · 查看模型用量`}
            onClick={() => setShowModels(true)}
          >
            <span>{modelLabel}</span>
            <Icon name="right" size={12} />
          </button>
          {c.background && <span className="tag quiet">后台任务</span>}
          <span>{count(c.ownTurns)} 条请求</span>
          <span className="cost conversation-cost" title="仅汇总本会话已收录请求的费用">
            整段费用 <b>{archivedCostLabel(c.archivedCost)}</b>
          </span>
        </p>
        <details className="conversation-properties">
          <summary className="workspace-disclosure">
            会话属性
            <Icon name="down" size={13} />
          </summary>
          <ConversationMetadata detail={detail} search={search} />
        </details>
      </div>
      {showModels && (
        <ConversationDialog title="整段会话的模型用量" dismiss={() => setShowModels(false)}>
          {() => <ModelUsage id={c.id} />}
        </ConversationDialog>
      )}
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
  const threadFork = detail.forkedFromThread;
  const declaredBranches = detail.branchesPreview.filter((branch) => branch.atTurn === null);
  const rate = hitRate(c.cacheReadTokens, c.inputTotalTokens);
  return (
    <div className="conversation-metadata-content">
      <p className="facts">
        <span>会话 #{c.id}</span>
        {c.inheritedTurns > 0 && (
          <span>
            继承 <b>{c.inheritedTurns}</b> 条请求
          </span>
        )}
        <span>
          输入 <b title={exactTokens(c.inputTokens)}>{formatTokens(c.inputTokens)}</b> · 输出{' '}
          <b title={exactTokens(c.outputTokens)}>{formatTokens(c.outputTokens)}</b> Token
        </span>
        {(c.cacheReadTokens != null || c.cacheWriteTokens != null) && (
          <span>
            缓存读取{' '}
            <b title={exactTokens(c.cacheReadTokens)}>{formatTokens(c.cacheReadTokens ?? null)}</b>{' '}
            · 写入{' '}
            <b title={exactTokens(c.cacheWriteTokens)}>
              {formatTokens(c.cacheWriteTokens ?? null)}
            </b>
            {rate && ` · 命中率 ${rate}`}
          </span>
        )}
        {c.searchCount > 0 && (
          <span title="费用合计已包含这些搜索请求">
            含联网搜索 <b>{c.searchCount.toLocaleString()}</b> 次
          </span>
        )}
        <span className="muted">{dateTimeRange(c.firstAt, c.lastAt)}</span>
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
              search={openAt(search, detail.forkedFrom.id, detail.forkedFrom.turn)}
              className="link"
            >
              会话 #{detail.forkedFrom.id}「{detail.forkedFrom.title ?? '无标题'}」
            </Link>{' '}
            的请求步骤 {detail.forkedFrom.turn} 分出。
          </span>
        </p>
      )}
      {threadFork && (
        <p className="banner">
          <Icon name="fork" />
          <span>
            {threadFork.removed ? (
              '来源会话已被容量清理删除'
            ) : (
              <>
                从{' '}
                <Link
                  to="/"
                  activeOptions={{ exact: true }}
                  search={openAt(search, threadFork.id)}
                  className="link"
                >
                  会话 #{threadFork.id}「{threadFork.title ?? '无标题'}」
                </Link>{' '}
                分出
              </>
            )}
            （客户端声明）。
          </span>
        </p>
      )}
      {declaredBranches.length > 0 && (
        <p className="agents">
          客户端声明的分支：
          {declaredBranches.map((branch, index) => (
            <span key={branch.id}>
              {index > 0 && '、'}
              <Link
                to="/"
                activeOptions={{ exact: true }}
                search={openAt(search, branch.id)}
                className="link"
              >
                {branch.title || `会话 #${branch.id}`}
              </Link>
            </span>
          ))}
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

export function JumpControls({
  toTop,
  toEnd,
  toActivity,
  toAttachments,
}: {
  toTop: () => void;
  toEnd: () => void;
  toActivity?: () => void;
  toAttachments?: () => void;
}) {
  return (
    <div className="reader-jumps">
      {toAttachments && (
        <button
          type="button"
          className="jump-button"
          aria-haspopup="dialog"
          onClick={toAttachments}
        >
          会话附件
        </button>
      )}
      {toActivity && (
        <button type="button" className="jump-button" aria-haspopup="dialog" onClick={toActivity}>
          会话活动
        </button>
      )}
      <button type="button" className="jump-button" title="从会话开头阅读" onClick={toTop}>
        ↑ 回到开头
      </button>
      <button type="button" className="jump-button" title="跳到最近一次交互" onClick={toEnd}>
        ↓ 最新
      </button>
    </div>
  );
}

function ConversationDialog({
  title,
  dismiss,
  children,
}: {
  title: string;
  dismiss: () => void;
  children: (close: () => void) => ReactNode;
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
        <h2 id={titleId}>{title}</h2>
        <button
          type="button"
          className="icon-button"
          aria-label={`关闭${title}`}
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
              title={`无法显示${title}`}
            />
          )}
        >
          <Suspense fallback={<Loading label={`正在打开${title}…`} />}>
            {children(() => dialog.current?.close())}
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
    routeFocus: search.focus,
    start: initialStart(search.t),
    revision: 0,
  }));
  const [attachmentsOpen, setAttachmentsOpen] = useState(false);
  const [activityOpen, setActivityOpen] = useState(false);
  const instance = useId();
  const restart = (start: ReadingStart) =>
    setView((current) => ({
      routeTurn: search.t,
      routeFocus: search.focus,
      start,
      revision: current.revision + 1,
    }));
  if (view.routeTurn !== search.t || view.routeFocus !== search.focus)
    restart(initialStart(search.t));

  const windowKey = `${instance}:${view.revision}`;
  const interactions = useInteractionWindow(id, view.start, windowKey);
  if (detail.isPending) return <Loading label="正在打开会话…" />;
  if (detail.isError)
    return <ErrorState error={detail.error} retry={() => void detail.refetch()} />;
  return (
    <div className="conversation-reader">
      <ConversationHeader
        detail={detail.data}
        search={search}
        controls={
          <JumpControls
            toTop={() => restart({ kind: 'top' })}
            toEnd={() => restart({ kind: 'tail' })}
            toActivity={() => setActivityOpen(true)}
            toAttachments={() => setAttachmentsOpen(true)}
          />
        }
      />
      <OpenAttachments.Provider value={() => setAttachmentsOpen(true)}>
        <InteractionTranscript
          key={windowKey}
          query={interactions}
          detail={detail.data}
          start={view.start}
          search={search}
        />
      </OpenAttachments.Provider>
      {attachmentsOpen && (
        <ConversationDialog title="会话附件" dismiss={() => setAttachmentsOpen(false)}>
          {() => <ConversationAttachments id={id} />}
        </ConversationDialog>
      )}
      {activityOpen && (
        <ConversationDialog title="会话活动" dismiss={() => setActivityOpen(false)}>
          {(close) => (
            <ConversationActivity
              conversation={detail.data.conversation}
              search={search}
              selectTurn={(turn) => {
                close();
                if (search.t === turn) restart({ kind: 'anchor', turn });
              }}
            />
          )}
        </ConversationDialog>
      )}
    </div>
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
            会话 #{info.linked.conversationId} 的请求步骤 {info.linked.turnIndex}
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
  const info = row?.search ?? undefined;
  const title = info ? searchOperationsSummary(info.operations) : null;
  return (
    <>
      <section className="reader-head">
        <h1>{title ?? (meta ? meta.model || '未知模型' : '单条请求')}</h1>
        {meta && (
          <p className="facts">
            {title && <span>{meta.model || '未知模型'}</span>}
            {row && <span>思考配置 {thinkingLabel(row.thinking) || '未记录'}</span>}
            {row?.thinking?.upstreamModel && <span>上游模型 {row.thinking.upstreamModel}</span>}
            {row?.thinking?.reasoningTokens !== undefined && (
              <span>推理用量 {count(row.thinking.reasoningTokens)} Token</span>
            )}
            <span title={'收录时间 ' + dateTime(meta.received_at)}>
              {dateTime(meta.audit_at)}
              {meta.report_started_at === null ? ' · 收录' : ''}
            </span>
            <span className="mono" title={meta.host_request_id}>
              {shortId(meta.host_request_id || '无请求编号', 10)}
            </span>
            <span>
              用户 <b>{meta.user_label || '未知'}</b>
            </span>
            <span>
              Key <b>{meta.token_label || '未知'}</b>
            </span>
            {row && (
              <>
                <span
                  title={`${exactTokens(row.inputTokens) ?? '未知'} → ${exactTokens(row.outputTokens) ?? '未知'}`}
                >
                  {formatTokens(row.inputTokens)} → {formatTokens(row.outputTokens)} Token
                </span>
                <span>{duration(row.durationMs)}</span>
                <span className="cost" title="归档中的网关计费">
                  {requestCostLabel(row.charge, row.chargeUsd)}
                </span>
              </>
            )}
            {row && <RequestBadges request={row} />}
          </p>
        )}
        {row?.partial && (
          <p className="note">回复不完整，可能是流中断或提前停止。可在网关日志中核对结束原因。</p>
        )}
        {row?.truncated && (
          <p className="note">
            {row.protocol === 'openai_image'
              ? '图片响应超过网关的 1 MiB 采集上限。归档中可能缺少生成的图片，请在客户端查看结果。'
              : '网关只记录了这次回复的一部分。'}
          </p>
        )}
        {info ? (
          <SearchFacts info={info} search={search} />
        ) : row?.conversationId != null && row.turnIndex != null ? (
          <p className="note">
            <Link
              to="/"
              search={openAt(search, row.conversationId, row.turnIndex)}
              className="link"
            >
              在会话中定位请求步骤 {row.turnIndex}
            </Link>
          </p>
        ) : (
          row && (
            <p className="note">
              {row.protocol === 'unknown'
                ? '无法确定正文协议，已单独保留这条请求。'
                : '这条请求未归入会话。'}
              可在下方查看原始数据。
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
            {row && <GatewayLogDetails recordId={recordId} />}
            {info && <SearchOutput recordId={recordId} />}
            <h2 className="section-label">原始数据</h2>
            <RawBrowser recordId={recordId} />
          </>
        )}
      </div>
    </>
  );
}
