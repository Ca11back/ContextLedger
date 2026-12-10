import { useQuery } from '@tanstack/react-query';
import { Fragment, useState } from 'react';
import { charge, dateTime, duration, gatewayConfigMessages, tokens } from '../client/format';
import { readJson } from '../client/queries';
import type {
  GatewayArchivedDiagnostics,
  GatewayLogDiagnostic,
  GatewayLogEvent,
  GatewayLogResult,
  GatewayPluginStep,
} from '../gateway-contracts';
import { ErrorState } from './Feedback';
import '../gateway-ui.css';

const scopeLabels = {
  request: '按请求查询',
  realtime_connection: 'Realtime 连接级日志',
  async_task: '当前可关联的任务日志',
} satisfies Record<GatewayLogResult['scope'], string>;

const statusLabels = {
  ok: '已找到网关日志。',
  empty: 'New API 当前可见日志中没有匹配项。日志可能已过期或未记录。',
  disabled: '尚未配置 New API 日志连接。',
  missing_request_id: '归档没有网关请求编号，无法查询日志。',
  identity_unverified: '无法核实网关日志与归档的用户或 Key 身份。',
  forbidden: 'New API 拒绝读取日志，请检查日志读取权限。',
  timeout: '查询 New API 日志超时。',
  busy: 'New API 日志查询繁忙。',
  protocol_error: 'New API 返回的日志格式无法读取。',
  unavailable: '暂时无法连接 New API 日志接口。',
  partial: '仅取得部分可核实的网关日志。',
} satisfies Record<GatewayLogResult['status'], string>;

const diagnosticFields = [
  ['requestPath', '请求路径'],
  ['upstreamRequestId', '上游请求编号'],
  ['upstreamModel', '上游模型'],
  ['responseModel', '响应模型'],
  ['statusCode', 'HTTP 状态'],
  ['errorCode', '错误代码'],
  ['errorType', '错误类型'],
  ['billingSource', '计费来源'],
  ['firstResponseMs', '首响应'],
  ['streamStatus', '流状态'],
  ['streamEndReason', '流结束原因'],
  ['responseStatus', '响应状态'],
  ['streamErrorCount', '流错误数'],
  ['cacheTokens', '缓存读取 tokens'],
  ['cacheWriteTokens', '缓存写入 tokens'],
  ['modelRatio', '模型倍率'],
  ['completionRatio', '补全倍率'],
  ['groupRatio', '分组倍率'],
  ['subscriptionConsumed', '订阅扣减'],
] as const satisfies ReadonlyArray<[keyof GatewayLogDiagnostic, string]>;

function diagnosticValue(key: keyof GatewayLogDiagnostic, value: string | number) {
  if (key === 'billingSource') return value === 'wallet' ? '钱包' : '订阅';
  if (key === 'firstResponseMs' && typeof value === 'number') return `${value} ms`;
  return typeof value === 'number' ? value.toLocaleString() : value;
}

const pluginStages = {
  ingress: '接收请求',
  request: '准备请求',
  outbound: '发往上游',
  reply: '检查响应',
  egress: '返回客户端',
} satisfies Record<GatewayPluginStep['stage'], string>;

const pluginActions = {
  continue: '继续',
  reject: '拒绝',
  fail: '失败',
  stop: '停止响应',
  unchecked: '未检查',
} satisfies Record<NonNullable<GatewayPluginStep['action']>, string>;

function PluginDiagnostics({ summary }: { summary: GatewayLogDiagnostic['requestPlugins'] }) {
  if (!summary) return <span className="muted">插件处理诊断不可用</span>;
  return (
    <>
      {summary.steps.length > 0 && (
        <ol>
          {summary.steps.map(({ plugin, stage, action, effects, changes, masked }, index) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: repeated steps have no external ID and retain their original order.
            <li key={`${plugin}:${stage}:${index}`}>
              {[
                plugin,
                pluginStages[stage],
                action && pluginActions[action],
                effects !== undefined && `${effects.toLocaleString()} 项操作`,
                changes !== undefined && `${changes.toLocaleString()} 处修改`,
                masked !== undefined && `${masked.toLocaleString()} 处遮蔽`,
              ]
                .filter(Boolean)
                .join(' · ')}
            </li>
          ))}
        </ol>
      )}
      {summary.truncated && <p className="muted">仅显示部分插件处理步骤。</p>}
    </>
  );
}

export function ArchivedGatewayFacts({ archive }: { archive: GatewayArchivedDiagnostics }) {
  const facts = [
    ['请求路径', archive.requestPath],
    ['尝试编号', archive.attempt],
    ['响应类型', archive.responseContentType],
    [
      '原始响应大小',
      archive.responseBytes === undefined
        ? undefined
        : `${archive.responseBytes.toLocaleString()} B`,
    ],
  ] as const;
  return (
    <div className="gateway-event">
      <p className="muted">归档诊断</p>
      <dl className="turn-meta">
        {facts.map(([label, value]) =>
          value === undefined ? null : (
            <Fragment key={label}>
              <dt>{label}</dt>
              <dd>{value}</dd>
            </Fragment>
          ),
        )}
        {archive.requestPlugins && (
          <>
            <dt>插件处理</dt>
            <dd>
              <PluginDiagnostics summary={archive.requestPlugins} />
            </dd>
          </>
        )}
      </dl>
    </div>
  );
}

export function GatewayEvent({ event }: { event: GatewayLogEvent }) {
  const { diagnostic } = event;
  const channelAttempts = diagnostic?.channelAttempts;
  const channel = [event.channelName, event.channelId === null ? null : `#${event.channelId}`]
    .filter((value) => value !== null)
    .join(' ');
  const eventTime = event.createdAt * 1000;
  return (
    <li className="gateway-event">
      <div className="gateway-event-heading">
        <strong>{event.type === 2 ? '消耗日志' : '错误日志'}</strong>
        <time className="muted" dateTime={new Date(eventTime).toISOString()}>
          {dateTime(eventTime)}
        </time>
      </div>
      <dl className="turn-meta">
        {event.model !== null && (
          <>
            <dt>模型</dt>
            <dd>{event.model}</dd>
          </>
        )}
        {channel && (
          <>
            <dt>渠道</dt>
            <dd>{channel}</dd>
          </>
        )}
        {channelAttempts && channelAttempts.length > 0 && (
          <>
            <dt>渠道尝试顺序</dt>
            <dd>{channelAttempts.map((id) => `#${id}`).join(' → ')}</dd>
          </>
        )}
        <dt>日志额度</dt>
        <dd>{charge(event.quota)}</dd>
        {(event.promptTokens !== null || event.completionTokens !== null) && (
          <>
            <dt>输入 / 输出</dt>
            <dd>{tokens(event.promptTokens, event.completionTokens)}</dd>
          </>
        )}
        {event.durationSeconds !== null && (
          <>
            <dt>耗时</dt>
            <dd>{duration(event.durationSeconds * 1000)}</dd>
          </>
        )}
        {diagnosticFields.map(([key, label]) => {
          const value = diagnostic?.[key];
          if (typeof value !== 'string' && typeof value !== 'number') return null;
          return (
            <Fragment key={key}>
              <dt>{label}</dt>
              <dd>{diagnosticValue(key, value)}</dd>
            </Fragment>
          );
        })}
        <dt>插件处理</dt>
        <dd>
          <PluginDiagnostics summary={diagnostic?.requestPlugins} />
        </dd>
      </dl>
      {diagnostic?.otherMalformed && <p className="muted">这条日志的附加诊断无法读取。</p>}
    </li>
  );
}

function GatewayLogContent({ recordId }: { recordId: number }) {
  const query = useQuery({
    queryKey: ['gateway-log', recordId],
    queryFn: ({ signal }) =>
      readJson<GatewayLogResult>(`/api/requests/${recordId}/gateway-log`, signal),
    staleTime: 0,
    gcTime: 0,
  });
  const result = query.data;
  const retry = () => void query.refetch();
  if (query.error && !result) return <ErrorState error={query.error} retry={retry} />;
  if (!result)
    return (
      <p className="muted" role="status">
        正在查询网关日志…
      </p>
    );
  const canRefresh = result.status !== 'disabled' && result.status !== 'missing_request_id';
  const checkedAt = result.checkedAt;
  return (
    <div className="gateway-log-body">
      <p className="muted">
        New API · {result.source} · {scopeLabels[result.scope]}
        {checkedAt !== null && (
          <>
            {' · 查询于 '}
            <time dateTime={new Date(checkedAt).toISOString()}>{dateTime(checkedAt)}</time>
          </>
        )}
      </p>
      <div className="gateway-event-heading">
        <p role="status">
          {query.isFetching
            ? '正在查询网关日志…'
            : result.connectionIssue
              ? gatewayConfigMessages[result.connectionIssue]
              : statusLabels[result.status]}
          {result.status === 'partial' &&
            result.issue &&
            (result.issue === 'limit' ? ' 已达到查询上限。' : ` ${statusLabels[result.issue]}`)}
        </p>
        {canRefresh && (
          <button type="button" className="link small" disabled={query.isFetching} onClick={retry}>
            重新查询
          </button>
        )}
      </div>
      {query.error && <ErrorState error={query.error} />}
      {result.difference !== null && (
        <p>
          额度差额（New API 减归档）{' '}
          <strong>
            {result.difference.quota.toLocaleString('zh-CN', { signDisplay: 'exceptZero' })} quota
          </strong>
        </p>
      )}
      {result.events.length > 0 && (
        <ul className="gateway-events">
          {result.events.map((event, index) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: the ordered DTO has no row ID and duplicate events are meaningful.
            <GatewayEvent key={`${event.type}:${event.createdAt}:${index}`} event={event} />
          ))}
        </ul>
      )}
      {result.archived && <ArchivedGatewayFacts archive={result.archived} />}
    </div>
  );
}

function GatewayLogDisclosure({ recordId }: { recordId: number }) {
  const [open, setOpen] = useState(false);
  return (
    <details className="gateway-log" onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary>网关日志</summary>
      {open && <GatewayLogContent recordId={recordId} />}
    </details>
  );
}

export function GatewayLogDetails({ recordId }: { recordId: number }) {
  return <GatewayLogDisclosure key={recordId} recordId={recordId} />;
}
