import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { type FormEvent, useEffect, useId, useRef, useState } from 'react';
import { gatewayConfigMessages } from '../client/format';
import { ApiError, readJson } from '../client/queries';
import type {
  GatewayAuditCandidate,
  GatewayAuditResult,
  GatewayLogType,
  GatewayWindow,
} from '../gateway-contracts';
import { ErrorState } from './Feedback';
import '../gateway-ui.css';

const auditPath = '/api/gateway-audit';
const comparePath = `${auditPath}/compare`;
const auditKey = ['gateway-audit'] as const;
const maxWindowSeconds = 24 * 60 * 60;

const auditStatus = {
  idle: '尚无对账结果。',
  ok: '检查完成。',
  partial: '时间窗只完成了部分检查。',
  disabled: '尚未配置 New API 日志连接。',
  forbidden: 'New API 拒绝导出日志，请检查日志读取权限。',
  timeout: '导出 New API 日志超时。',
  busy: '已有日志导出在运行，请稍后重试。',
  protocol_error: 'New API 返回的导出数据未通过校验。',
  unavailable: '暂时无法连接 New API 日志导出接口。',
} satisfies Record<GatewayAuditResult['status'], string>;

const candidateStatus = {
  pending_verification: '待核实',
  upload_pending: '有同 ID 的待完成上传',
  known_deleted: '已知删除',
} satisfies Record<GatewayAuditCandidate['status'], string>;

const candidateReason = {
  unknown_path: '网关日志缺少可核实的请求路径',
  unknown_scope: '无法核实该请求属于归档范围',
  unverified_identity: '无法核实用户或 Key 身份',
  positive_output: '有输出，未发现归档',
  zero_output: '输出为零，需核实归档条件',
  error_log: '发现网关错误日志',
} satisfies Record<GatewayAuditCandidate['reason'], string>;

function logTypes(types: GatewayLogType[]) {
  return types.map((type) => (type === 2 ? '消耗' : '错误')).join('、');
}

function inputTime(seconds: number) {
  return new Date(seconds * 1000).toISOString().slice(0, 19);
}

function AuditTime({ seconds }: { seconds: number }) {
  return <time dateTime={`${inputTime(seconds)}Z`}>{inputTime(seconds).replace('T', ' ')}</time>;
}

function AuditWindow({ window }: { window: GatewayWindow }) {
  return (
    <>
      <AuditTime seconds={window.from} /> – <AuditTime seconds={window.to} />
    </>
  );
}

function initialWindow(): GatewayWindow {
  const to = Math.floor(Date.now() / 60_000) * 60 - 5 * 60;
  return { from: to - 60 * 60, to };
}

function retentionLabel(seconds: number) {
  if (seconds % 86_400 === 0) return `${seconds / 86_400} 天`;
  if (seconds % 3600 === 0) return `${seconds / 3600} 小时`;
  return `${seconds.toLocaleString()} 秒`;
}

async function compare(window: GatewayWindow, signal: AbortSignal) {
  const response = await fetch(comparePath, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(window),
    credentials: 'same-origin',
    cache: 'no-store',
    signal,
  });
  if (response.status === 400) throw new Error('服务器拒绝了该时间窗，请检查起止时间。');
  if (!response.ok) throw new ApiError(response.status);
  return response.json() as Promise<GatewayAuditResult>;
}

function CandidateList({ candidates }: { candidates: GatewayAuditCandidate[] }) {
  if (!candidates.length) return null;
  return (
    <ul className="gateway-candidate-list">
      {candidates.map((candidate) => (
        <li key={JSON.stringify([candidate.requestId, candidate.userId, candidate.tokenId])}>
          <div className="gateway-event-heading">
            <code className="mono gateway-request-id">{candidate.requestId}</code>
            <span className="tag quiet">{candidateStatus[candidate.status]}</span>
          </div>
          <p className="muted small">
            <AuditTime seconds={candidate.createdAt} /> · {logTypes(candidate.types)}{' '}
            {candidate.eventCount.toLocaleString()} 条
            {candidate.userId !== null && ` · 用户 #${candidate.userId}`}
            {candidate.tokenId !== null && ` · Key #${candidate.tokenId}`}
            {' · '}
            {candidateReason[candidate.reason]}
          </p>
        </li>
      ))}
    </ul>
  );
}

function AuditCandidates({ result }: { result: GatewayAuditResult }) {
  if (result.candidates.length === 0 && result.status === 'idle') return null;
  const counts = { pending_verification: 0, upload_pending: 0, known_deleted: 0 };
  const visible: GatewayAuditCandidate[] = [];
  const zero: GatewayAuditCandidate[] = [];
  let positive = 0;
  for (const candidate of result.candidates) {
    counts[candidate.status]++;
    if (candidate.status === 'pending_verification' && candidate.reason === 'positive_output')
      positive++;
    if (candidate.reason === 'zero_output') zero.push(candidate);
    else visible.push(candidate);
  }
  const retention = retentionLabel(result.limits.retentionSeconds);
  return (
    <section className="gateway-candidates" aria-label="对账候选">
      <h3>
        对账候选 · {result.runOrigin === 'scheduled' ? `近 ${retention} 发现` : '本次检查时段'}
      </h3>
      <p>候选来自可见网关日志，仍需结合采集范围与本地线索确认。</p>
      <p className="muted small">
        当前显示 {result.candidates.length} 条 · 待核实 {counts.pending_verification}（其中有输出{' '}
        {positive}） · 上传中 {counts.upload_pending} · 已知删除 {counts.known_deleted}
        {' · 保留 '}
        {retention}，至多 {result.limits.candidates.toLocaleString()} 条
      </p>
      <CandidateList candidates={visible} />
      {zero.length > 0 && (
        <details className="gateway-coverage">
          <summary>零输出候选（{zero.length}）</summary>
          <CandidateList candidates={zero} />
        </details>
      )}
    </section>
  );
}

function AuditCoverage({ result }: { result: GatewayAuditResult }) {
  return (
    <>
      {result.consumption === 'observed' && (
        <p className="muted">近期对账已看到消耗日志。当前日志设置以运维核实为准。</p>
      )}
      {result.consumption === 'unknown' && result.window !== null && (
        <p className="gateway-alert">近期对账未见消耗日志，消耗日志设置未知。</p>
      )}
      {result.consumption === 'confirmed_disabled' && (
        <p className="gateway-alert">
          {result.consumptionConfirmedAt !== null && (
            <>
              <AuditTime seconds={Math.floor(result.consumptionConfirmedAt / 1000)} />{' '}
            </>
          )}
          已核实关闭消耗日志，消耗覆盖受限。
        </p>
      )}
      {result.coverage.length > 0 && (
        <details className="gateway-coverage">
          <summary>已读取的时间段（{result.coverage.length}）</summary>
          <ul>
            {result.coverage.map((span) => (
              <li key={`${span.from}:${span.to}:${span.types.join(',')}`}>
                <AuditWindow window={span} /> · {logTypes(span.types)}
              </li>
            ))}
          </ul>
        </details>
      )}
      {result.gaps.length > 0 && (
        <details className="gateway-coverage">
          <summary>待补查的时间段（{result.gaps.length}）</summary>
          <ul>
            {result.gaps.map((gap) => (
              <li key={`${gap.from}:${gap.to}:${gap.reason}`}>
                <AuditWindow window={gap} /> ·{' '}
                {gap.reason === 'saturated' ? '达到查询上限' : '待检查'}
              </li>
            ))}
          </ul>
        </details>
      )}
    </>
  );
}

function AuditResult({ result }: { result: GatewayAuditResult }) {
  const reason = result.issue;
  return (
    <div className="gateway-audit-result">
      <p className="muted small">
        New API · {result.source} · 定时对账{result.scheduleEnabled ? '已开启' : '未开启'}
      </p>
      <p role="status">
        {result.runOrigin === 'scheduled' && '最近一次定时检查 · '}
        {result.runOrigin === 'manual' && '最近一次手动检查 · '}
        {result.checkedAt !== null && (
          <>
            <AuditTime seconds={Math.floor(result.checkedAt / 1000)} /> ·{' '}
          </>
        )}
        {result.connectionIssue
          ? gatewayConfigMessages[result.connectionIssue]
          : auditStatus[result.status]}
        {result.status === 'partial' &&
          reason &&
          (reason === 'limit'
            ? ' 已达到查询上限。'
            : reason === 'storage_budget'
              ? ' 账本剩余空间不足。'
              : ` ${auditStatus[reason]}`)}
      </p>
      {result.truncated && (
        <p className="gateway-alert">达到显示或保留上限，当前只显示部分结果。</p>
      )}
      {result.window && (
        <p>
          检查时段 <AuditWindow window={result.window} />
        </p>
      )}
      {result.continuousFrom != null && result.continuousThrough !== null && (
        <p>
          消费与错误日志连续覆盖{' '}
          <AuditWindow window={{ from: result.continuousFrom, to: result.continuousThrough }} />
        </p>
      )}
      {result.expiredGap && (
        <p className="gateway-alert">
          已超出自动补扫范围的历史断档 <AuditWindow window={result.expiredGap} />
        </p>
      )}
      {result.nextRetryAt != null && (
        <p className="muted">
          下次自动重试最早于 <AuditTime seconds={Math.floor(result.nextRetryAt / 1000)} />
        </p>
      )}
      <AuditCoverage result={result} />
      {result.status !== 'disabled' && <AuditCandidates result={result} />}
    </div>
  );
}

function GatewayAuditContent() {
  const id = useId();
  const [defaults] = useState(initialWindow);
  const [validation, setValidation] = useState('');
  const controller = useRef<AbortController | null>(null);
  const queryClient = useQueryClient();
  const query = useQuery({
    queryKey: auditKey,
    queryFn: ({ signal }) => readJson<GatewayAuditResult>(auditPath, signal),
    staleTime: 0,
  });
  const check = useMutation({
    mutationFn: async (window: GatewayWindow) => {
      const abort = new AbortController();
      controller.current = abort;
      try {
        return await compare(window, abort.signal);
      } finally {
        controller.current = null;
      }
    },
    onSuccess: (result) => {
      if (result.status !== 'busy') queryClient.setQueryData(auditKey, result);
    },
  });
  useEffect(() => () => controller.current?.abort(), []);

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (check.isPending || controller.current) return;
    const data = new FormData(event.currentTarget);
    const from = Date.parse(`${data.get('from')}Z`) / 1000;
    const to = Date.parse(`${data.get('to')}Z`) / 1000;
    const error =
      !Number.isSafeInteger(from) || !Number.isSafeInteger(to) || from < 1 || from >= to
        ? '请选择有效时间，结束时间需晚于开始时间。'
        : to > Math.floor(Date.now() / 1000) + 1
          ? '结束时间需在当前时间之前。'
          : to - from > maxWindowSeconds
            ? '一次最多检查 24 小时，请缩短时间范围。'
            : '';
    setValidation(error);
    if (error) event.currentTarget.querySelector<HTMLInputElement>('input[name="to"]')?.focus();
    else check.mutate({ from, to });
  }

  return (
    <div className="gateway-audit-body">
      <div className="gateway-event-heading">
        <p id={`${id}-time`} className="muted small">
          时间均为 UTC。检查时段包含开始时间，结束时间为下一时段的起点。
        </p>
        <button
          type="button"
          className="link small"
          disabled={query.isFetching || check.isPending}
          onClick={() => {
            check.reset();
            void query.refetch();
          }}
        >
          刷新状态
        </button>
      </div>
      {query.data?.status !== 'disabled' && (
        <form
          action={comparePath}
          method="post"
          onSubmit={submit}
          onInput={() => setValidation('')}
          aria-label="手动对账"
          className="gateway-audit-form"
        >
          <label htmlFor={`${id}-from`}>
            开始时间
            <input
              id={`${id}-from`}
              name="from"
              type="datetime-local"
              required
              step="1"
              defaultValue={inputTime(defaults.from)}
              aria-describedby={`${id}-time${validation ? ` ${id}-error` : ''}`}
              aria-invalid={validation ? true : undefined}
            />
          </label>
          <label htmlFor={`${id}-to`}>
            结束时间
            <input
              id={`${id}-to`}
              name="to"
              type="datetime-local"
              required
              step="1"
              defaultValue={inputTime(defaults.to)}
              aria-describedby={`${id}-time${validation ? ` ${id}-error` : ''}`}
              aria-invalid={validation ? true : undefined}
            />
          </label>
          <button type="submit" className="ghost" disabled={check.isPending || query.isFetching}>
            {check.isPending ? '正在对账…' : '检查时间窗'}
          </button>
          <p className="small danger" id={`${id}-error`} role="status">
            {validation}
          </p>
        </form>
      )}
      {query.error && <ErrorState error={query.error} />}
      {check.error && <ErrorState error={check.error} />}
      {check.data?.status === 'busy' && <p role="status">{auditStatus.busy}</p>}
      {query.data && <AuditResult result={query.data} />}
      {query.isPending && !query.error && <p className="muted">正在读取对账状态…</p>}
    </div>
  );
}

export function GatewayAuditPanel() {
  const [opened, setOpened] = useState(false);
  return (
    <details
      className="overview-card gateway-audit"
      onToggle={(event) => {
        if (event.currentTarget.open) setOpened(true);
      }}
    >
      <summary>网关归档对账</summary>
      {opened && <GatewayAuditContent />}
    </details>
  );
}
