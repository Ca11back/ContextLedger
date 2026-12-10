import { type ArchivedCost, safeArchivedAmount } from '../archived-cost-contracts';
import type { GatewayConfigIssue } from '../gateway-contracts';

export const gatewayConfigMessages = {
  missing_url: '缺少 New API 地址。',
  missing_pat: '缺少 New API 只读令牌。',
  invalid_url: 'New API 地址格式有误。',
  insecure_url: '外部 New API 地址需要使用 HTTPS。',
  invalid_pat: 'New API 只读令牌格式有误。',
  invalid_audit_enabled: '自动对账开关配置有误。',
  invalid_audit_hours: '自动对账时间段配置有误。',
  invalid_audit_time_zone: '自动对账时区配置有误。',
  invalid_consumption_disabled_at: '消费日志关闭时间配置有误。',
  audit_requires_connection: '自动对账需要先配置 New API 连接。',
} satisfies Record<GatewayConfigIssue, string>;

export function bytes(n: number) {
  if (n >= 1_000_000_000) return `${(n / 1_000_000_000).toFixed(2)} GB`;
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)} MB`;
  if (n >= 1000) return `${(n / 1000).toFixed(1)} KB`;
  return `${n} B`;
}

export function dateTime(n: number) {
  return new Date(n).toLocaleString('zh-CN', { hour12: false });
}

export function clock(n: number) {
  return new Date(n).toLocaleTimeString('zh-CN', { hour12: false });
}

export function dateTimeRange(start: number, end: number) {
  const sameDay = new Date(start).toDateString() === new Date(end).toDateString();
  return `${dateTime(start)} – ${sameDay ? clock(end) : dateTime(end)}`;
}

/** Short relative label for list rows: time today, otherwise month/day time. */
export function when(n: number, now = Date.now()) {
  const date = new Date(n);
  const today = new Date(now);
  const sameDay = date.toDateString() === today.toDateString();
  const time = date.toLocaleTimeString('zh-CN', {
    hour12: false,
    hour: '2-digit',
    minute: '2-digit',
  });
  return sameDay ? time : `${date.getMonth() + 1}/${date.getDate()} ${time}`;
}

export function count(n: number | null) {
  return n === null ? '未知' : n.toLocaleString();
}

function isTokenCount(n: number | null | undefined): n is number {
  return n != null && Number.isSafeInteger(n) && n >= 0;
}

export function exactTokens(n: number | null | undefined): string | undefined {
  return isTokenCount(n) ? String(n) : undefined;
}

/** Compact decimal token count, truncated to two fractional digits. */
export function formatTokens(n: number | null): string {
  if (!isTokenCount(n)) return '未知';
  if (n <= 1000) return String(n);

  // Integer arithmetic keeps the display at or below the exact token count.
  const value = BigInt(n);
  const [unit, suffix]: [bigint, string] =
    value >= 1_000_000_000n
      ? [1_000_000_000n, 'B']
      : value >= 1_000_000n
        ? [1_000_000n, 'M']
        : [1000n, 'K'];
  const whole = value / unit;
  const hundredths = ((value % unit) * 100n) / unit;
  if (hundredths === 0n) return `${whole}${suffix}`;
  const fraction = hundredths.toString().padStart(2, '0').replace(/0$/, '');
  return `${whole}.${fraction}${suffix}`;
}

export function tokens(input: number | null, output: number | null) {
  return `${formatTokens(input)} → ${formatTokens(output)} tokens`;
}

export function duration(ms: number | null) {
  if (ms === null) return '耗时未知';
  return ms >= 1000 ? `${(ms / 1000).toFixed(1)} s` : `${Math.round(ms)} ms`;
}

/** Gateway charge in quota units. */
export function charge(quota: number | null | undefined) {
  if (quota === null || quota === undefined) return '费用未知';
  return `${quota.toLocaleString()} quota`;
}

const usdSmall = new Intl.NumberFormat('en-US', {
  minimumSignificantDigits: 2,
  maximumSignificantDigits: 2,
});
const usdLarge = new Intl.NumberFormat('en-US', {
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});

/** Gateway charge in USD: two decimals from $1, two significant digits below; null = unknown. */
export function usd(value: number | null | undefined) {
  if (value === null || value === undefined || !Number.isFinite(value)) return '费用未知';
  const text =
    value === 0 ? '0.00' : Math.abs(value) >= 1 ? usdLarge.format(value) : usdSmall.format(value);
  return `$${text}`;
}

/**
 * Cost label: "$0.12 · 12,000 quota" when both units are known, whichever is known otherwise,
 * null when neither.
 */
export function cost(quota: number | null | undefined, usdValue: number | null | undefined) {
  const parts: string[] = [];
  if (safeArchivedAmount(usdValue) !== null) parts.push(usd(usdValue));
  if (safeArchivedAmount(quota) !== null) parts.push(charge(quota));
  return parts.length > 0 ? parts.join(' · ') : null;
}

export function requestCostLabel(quota: number | null, usdValue: number | null) {
  const amount = cost(quota, usdValue);
  if (amount === null) return '费用未知';
  if (safeArchivedAmount(usdValue) === null) return `${amount} · USD 未知`;
  if (safeArchivedAmount(quota) === null) return `${amount} · quota 未知`;
  return amount;
}

export function archivedCostLabel(archived: ArchivedCost) {
  if (archived.requestCount === 0) return '无记录';
  const amount = cost(archived.quota.total, archived.usd.total);
  if (archived.usd.knownCount === 0 && archived.quota.knownCount === 0) return '费用未知';

  const notes: string[] = [];
  for (const [name, unit] of [
    ['USD', archived.usd],
    ['quota', archived.quota],
  ] as const) {
    if (unit.knownCount === null || unit.missingCount === null) {
      notes.push(`${name} 合计与缺项数无法核实`);
      continue;
    }
    if (unit.total === null && unit.knownCount > 0) notes.push(`${name} 合计无法安全表示`);
    if (unit.missingCount > 0) notes.push(`${name} 有 ${count(unit.missingCount)} 条费用未知`);
  }
  return [amount && (notes.length ? `已知合计 ${amount}` : amount), ...notes]
    .filter(Boolean)
    .join('，');
}

/** Cache hit share as a percentage label; null when either value is unknown or the total is 0. */
export function hitRate(read: number | null | undefined, total: number | null | undefined) {
  if (read === null || read === undefined || total === null || total === undefined || total <= 0)
    return null;
  const share = Math.min(1, read / total) * 100;
  if (share > 0 && share < 0.5) return '<1%';
  return `${Math.round(share)}%`;
}

/** "缓存命中 142K（95%）"; null when cache reads are unknown. */
export function cacheHit(read: number | null | undefined, total: number | null | undefined) {
  if (!isTokenCount(read)) return null;
  const rate = hitRate(read, total);
  return `缓存命中 ${formatTokens(read)}${rate ? `（${rate}）` : ''}`;
}

/** Middle ellipsis for long ids; the full value stays in title / copy. */
export function shortId(id: string, keep = 6) {
  return id.length <= keep * 2 + 1 ? id : `${id.slice(0, keep)}…${id.slice(-keep)}`;
}

export function lineCount(text: string) {
  let lines = 1;
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) lines++;
  return lines;
}

export function firstLines(text: string, lines: number) {
  let seen = 0;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10 && ++seen === lines) return text.slice(0, i);
  }
  return text;
}

export const searchKindLabel = {
  search: '搜索',
  literature: '论文',
  image: '图片',
  open: '打开',
  click: '点击',
  find: '查找',
  other: '其他',
} as const;

/** One-line summary of web search operations: the first one plus how many follow. */
export function searchOperationsSummary(
  operations: readonly { kind: keyof typeof searchKindLabel; text: string }[],
) {
  const first = operations[0];
  if (!first) return '联网搜索';
  const label = `${searchKindLabel[first.kind] ?? searchKindLabel.other}${first.text ? `「${first.text}」` : ''}`;
  return operations.length > 1 ? `${label} 等 ${operations.length} 项` : label;
}
