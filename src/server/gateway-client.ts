import { object } from '../contracts';
import type {
  GatewayAuditReason,
  GatewayFailure,
  GatewayLogDiagnostic,
  GatewayLogEvent,
  GatewayLogType,
  GatewayPluginStep,
  GatewayWindow,
} from '../gateway-contracts';
import type { GatewayConfig } from './gateway-config';

export type GatewayFetch = (url: URL, init: RequestInit) => Promise<Response>;
export const maxGatewayTimestamp = 253402300799;

export class GatewayError extends Error {
  constructor(readonly code: GatewayFailure | 'limit') {
    super(code);
  }
}

export function gatewayFailure(error: unknown, signal: AbortSignal) {
  if (signal.aborted) return 'timeout';
  if (error instanceof GatewayError) return error.code;
  return 'unavailable';
}

export const boundedNumber = (value: unknown) =>
  typeof value === 'number' &&
  Number.isFinite(value) &&
  value >= 0 &&
  value <= Number.MAX_SAFE_INTEGER
    ? value
    : null;

function count(value: unknown) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

export function gatewayId(value: unknown) {
  if (typeof value === 'string' && !/^[1-9]\d{0,15}$/.test(value)) return null;
  const id = count(typeof value === 'string' ? Number(value) : value);
  return id === 0 ? null : id;
}

export function gatewayRequestId(value: unknown): string | null {
  return typeof value === 'string' &&
    value.trim().length > 0 &&
    !/[\p{Cc}\p{Cs}]/u.test(value) &&
    Buffer.byteLength(value) <= 512
    ? value
    : null;
}

export interface AuditEvent {
  requestId: string;
  userId: number | null;
  tokenId: number | null;
  createdAt: number;
  type: GatewayLogType;
  reason: GatewayAuditReason;
}

function gatewayRow(value: unknown) {
  const row = object(value);
  const createdAt = count(row.created_at);
  const type = count(row.type);
  if (createdAt === null || createdAt > maxGatewayTimestamp || type === null)
    throw new GatewayError('protocol_error');
  let other = {};
  let otherMalformed = false;
  if (row.other != null && row.other !== '') {
    try {
      const parsed: unknown = typeof row.other === 'string' ? JSON.parse(row.other) : null;
      other = object(parsed);
      otherMalformed = other !== parsed;
    } catch {
      otherMalformed = true;
    }
  }
  return {
    row,
    createdAt,
    type,
    requestId: gatewayRequestId(row.request_id),
    userId: gatewayId(row.user_id),
    tokenId: gatewayId(row.token_id),
    other: object(other),
    otherMalformed,
  };
}

type GatewayRow = ReturnType<typeof gatewayRow>;

// Reject address-like text in short diagnostics, including IPv6 embedded in
// labels, bracketed addresses and addresses followed by a port or zone.
const addressLike = /::|\b\d{1,3}(?:\.\d{1,3}){3}\b|(?:[\da-f]{1,4}:){7}[\da-f]{1,4}/i;

function label(value: unknown) {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length > 128 ||
    /[\p{Cc}\p{Cs}]|:\/\/|\b(?:nap_|sk-)/iu.test(value) ||
    addressLike.test(value)
  )
    return null;
  return value;
}

// Model names, IDs and codes are kept only in the identifier form. In particular, free-form
// upstream errors, config information, addresses and stream error messages stay upstream.
function identifier(value: unknown) {
  const text = typeof value === 'number' && Number.isSafeInteger(value) ? String(value) : value;
  return typeof text === 'string' &&
    /^[a-zA-Z0-9_][a-zA-Z0-9_.:/@-]{0,127}$/.test(text) &&
    !text.includes('://') &&
    !addressLike.test(text) &&
    !/^(?:nap_|sk-)/i.test(text)
    ? text
    : undefined;
}

const knownRequestPaths = new Set([
  '/v1/alpha/search',
  '/v1/audio/speech',
  '/v1/audio/transcriptions',
  '/v1/audio/translations',
  '/v1/chat/completions',
  '/v1/completions',
  '/v1/edits',
  '/v1/embeddings',
  '/v1/images/edits',
  '/v1/images/generations',
  '/v1/messages',
  '/v1/moderations',
  '/v1/realtime',
  '/v1/rerank',
  '/v1/responses',
  '/v1/responses/compact',
  '/v1/tools/fetch',
  '/v1/tools/search',
  '/v1/videos',
]);

export function protocolRequestPath(value: unknown) {
  if (typeof value !== 'string' || value.length > 256) return undefined;
  if (knownRequestPaths.has(value)) return value;
  const gemini =
    /^\/(v1|v1beta)\/models\/[\w.-]+:(generateContent|streamGenerateContent|embedContent|batchEmbedContents|predictLongRunning)$/.exec(
      value,
    );
  if (gemini) return `/${gemini[1]}/models/{model}:${gemini[2]}`;
  if (/^\/v1\/engines\/[\w.-]+\/embeddings$/.test(value)) return '/v1/engines/{model}/embeddings';
  return undefined;
}

const maxPluginSteps = 12;

export function pluginSteps(value: unknown, mode: 'admin' | 'public' | 'archived') {
  const summary = mode === 'archived' ? object(value) : {};
  const entries = mode === 'archived' ? summary.steps : value;
  if (!Array.isArray(entries)) return undefined;
  const steps: GatewayPluginStep[] = [];
  let truncated = entries.length > maxPluginSteps || summary.truncated === true;
  for (const entry of entries.slice(0, maxPluginSteps)) {
    const {
      plugin,
      stage,
      action,
      effects,
      changes,
      more_changes,
      masked,
      rejected,
      unchecked,
      truncated: moreSteps,
    } = object(entry);
    if (mode !== 'archived' && (count(moreSteps) ?? 0) > 0) truncated = true;
    if (
      typeof plugin !== 'string' ||
      !/^(?!nap_|sk-)[a-z][a-z0-9_-]{0,63}$/i.test(plugin) ||
      (stage !== 'ingress' &&
        stage !== 'request' &&
        stage !== 'outbound' &&
        stage !== 'reply' &&
        stage !== 'egress')
    )
      continue;
    if (mode === 'admin') {
      steps.push({
        plugin,
        stage,
        action:
          action === 'continue' ||
          action === 'reject' ||
          action === 'fail' ||
          action === 'stop' ||
          action === 'unchecked'
            ? action
            : undefined,
        effects: count(effects) ?? undefined,
      });
    } else if (mode === 'archived') {
      steps.push({
        plugin,
        stage,
        action: action === 'reject' || action === 'unchecked' ? action : undefined,
        changes: count(changes) ?? undefined,
        masked: count(masked) ?? undefined,
      });
    } else {
      steps.push({
        plugin,
        stage,
        action: Object.keys(object(rejected)).length
          ? 'reject'
          : unchecked === true
            ? 'unchecked'
            : undefined,
        changes: Array.isArray(changes)
          ? (count(changes.length + (count(more_changes) ?? 0)) ?? undefined)
          : (count(more_changes) ?? undefined),
        masked: count(masked) ?? undefined,
      });
    }
  }
  return steps.length || truncated ? { steps, truncated } : undefined;
}

function detailEvent(item: GatewayRow, type: GatewayLogType): GatewayLogEvent {
  const { row, other } = item;
  const stream = object(other.stream_status);
  const admin = object(other.admin_info);
  const responseModel = object(other.response_model);
  const attempts = admin.use_channel;
  const channelAttempts =
    Array.isArray(attempts) && attempts.length <= 32 ? attempts.map(gatewayId) : [];
  const diagnostic: GatewayLogDiagnostic = {
    requestPath: protocolRequestPath(other.request_path),
    requestPlugins:
      pluginSteps(admin.request_plugins, 'admin') ?? pluginSteps(other.request_plugins, 'public'),
    upstreamRequestId: identifier(row.upstream_request_id),
    upstreamModel:
      identifier(other.upstream_model_name) ?? identifier(responseModel.upstream_model),
    responseModel: identifier(responseModel.returned_model) ?? identifier(other.response_model),
    errorCode: identifier(other.error_code ?? other.upstream_error_code),
    errorType: identifier(other.error_type ?? other.upstream_error_type),
    statusCode: count(other.status_code) ?? undefined,
    billingSource:
      other.billing_source === 'wallet' || other.billing_source === 'subscription'
        ? other.billing_source
        : undefined,
    firstResponseMs: boundedNumber(other.frt) ?? undefined,
    streamStatus: identifier(stream.status),
    streamEndReason: identifier(stream.end_reason),
    responseStatus: identifier(stream.response_status),
    streamErrorCount: count(stream.error_count) ?? undefined,
    cacheTokens: count(other.cache_tokens) ?? undefined,
    cacheWriteTokens: count(other.cache_write_tokens) ?? undefined,
    modelRatio: boundedNumber(other.model_ratio) ?? undefined,
    completionRatio: boundedNumber(other.completion_ratio) ?? undefined,
    groupRatio: boundedNumber(other.group_ratio) ?? undefined,
    subscriptionConsumed: count(other.subscription_consumed) ?? undefined,
    channelAttempts:
      channelAttempts.length && channelAttempts.every((id) => id !== null)
        ? channelAttempts
        : undefined,
    otherMalformed: item.otherMalformed,
  };
  return {
    type,
    createdAt: item.createdAt,
    quota: type === 2 ? count(row.quota) : null,
    model: identifier(row.model_name) ?? null,
    channelId: gatewayId(row.channel),
    channelName: label(row.channel_name),
    durationSeconds: count(row.use_time),
    promptTokens: type === 2 ? count(row.prompt_tokens) : null,
    completionTokens: type === 2 ? count(row.completion_tokens) : null,
    diagnostic,
  };
}

export function verifiedEvent(item: GatewayRow, userId: number, tokenId: number) {
  if (
    (item.userId !== null && item.userId !== userId) ||
    (item.tokenId !== null && item.tokenId !== tokenId)
  )
    return 'conflict';
  if (item.userId === null || item.tokenId === null) return 'identity_unverified';
  if (item.type !== 2 && item.type !== 5) return 'other_event';
  return detailEvent(item, item.type);
}

const conversationPath =
  /^\/(?:v1\/(?:chat\/completions|completions|responses(?:\/compact)?|messages|alpha\/search)|v1(?:beta)?\/models\/[^/]+:(?:generateContent|streamGenerateContent))$/;

export function comparableEvent(item: GatewayRow) {
  const stream = object(item.other.stream_status);
  return (
    !item.otherMalformed &&
    typeof item.other.request_path === 'string' &&
    conversationPath.test(item.other.request_path) &&
    item.other.violation_fee !== true &&
    item.other.is_task !== true &&
    !item.other.task_id &&
    item.other.status_code !== 206 &&
    (item.row.is_stream === true
      ? stream.status === 'ok' && !['failed', 'incomplete'].includes(String(stream.response_status))
      : stream.status === undefined || stream.status === 'ok')
  );
}

function auditEvent(item: GatewayRow, type: GatewayLogType): AuditEvent | null {
  const { requestId, userId, tokenId, createdAt, row, other } = item;
  const path = typeof other.request_path === 'string' ? other.request_path : '';
  if (
    requestId === null ||
    other.violation_fee === true ||
    other.is_task === true ||
    other.task_id ||
    (row.token_id === 0 && row.token_name === 'Model test') ||
    /(?:^|\/)embeddings?(?:\/|$|:)|:(?:batchEmbedContents?|embedContent)$|^\/(?:api(?:\/|$)|healthz$|v1\/(?:realtime|videos?|tasks)(?:\/|$)|(?:[^/]+\/)?mj\/|suno\/)/.test(
      path,
    )
  )
    return null;
  let reason: GatewayAuditReason = 'unknown_scope';
  if (userId === null || tokenId === null) reason = 'unverified_identity';
  else if (path.length === 0) reason = 'unknown_path';
  else if (type === 5) reason = 'error_log';
  else if (conversationPath.test(path) && (count(row.completion_tokens) ?? 0) > 0)
    reason = 'positive_output';
  else if (
    /^\/v1\/(?:chat\/completions|responses(?:\/compact)?)$/.test(path) &&
    row.completion_tokens === 0
  )
    reason = 'zero_output';
  return { requestId, userId, tokenId, createdAt, type, reason };
}

export interface GatewayBudget {
  bytes: number;
  rows: number;
}
const lineLimit = 128 * 1024;
const exportLock = 'Another log export is running. Try again after it finishes.';
const decoder = new TextDecoder('utf-8', { fatal: true });

function parse(bytes: Uint8Array): unknown {
  try {
    return JSON.parse(decoder.decode(bytes));
  } catch {
    throw new GatewayError('protocol_error');
  }
}

function mime(response: Response) {
  return response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase();
}

async function* chunks(response: Response, budget: GatewayBudget, signal: AbortSignal) {
  const reader = response.body?.getReader();
  if (!reader) throw new GatewayError('protocol_error');
  try {
    for (;;) {
      signal.throwIfAborted();
      const { value, done } = await reader.read();
      signal.throwIfAborted();
      if (done) return;
      budget.bytes -= value.byteLength;
      if (budget.bytes < 0) throw new GatewayError('limit');
      yield value;
    }
  } finally {
    // Cancel on a size/decode failure, even when the server has not sent EOF.
    void reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

async function json(response: Response, budget: GatewayBudget, signal: AbortSignal) {
  if (mime(response) !== 'application/json') {
    void response.body?.cancel().catch(() => undefined);
    throw new GatewayError('protocol_error');
  }
  const parts: Uint8Array[] = [];
  for await (const chunk of chunks(response, budget, signal)) parts.push(chunk);
  return object(parse(Buffer.concat(parts)));
}

function statusError(response: Response) {
  if (response.status === 401 || response.status === 403) return 'forbidden';
  if (response.status === 408 || response.status === 504) return 'timeout';
  if (response.status === 409 || response.status === 429) return 'busy';
  return response.status < 500 ? 'protocol_error' : 'unavailable';
}

function businessError(data: ReturnType<typeof object>): GatewayError {
  if (data.message_key === exportLock || data.message === exportLock)
    return new GatewayError('busy');
  if (data.code === 'ACCESS_TOKEN_SCOPE_DENIED' || data.code === 'AUTH_SESSION_REQUIRED')
    return new GatewayError('forbidden');
  return new GatewayError('protocol_error');
}

export class GatewayClient {
  constructor(
    readonly config: GatewayConfig,
    private readonly fetcher: GatewayFetch = fetch,
  ) {}

  private async get(
    path: '/api/log/' | '/api/log/export',
    params: Record<string, string>,
    signal: AbortSignal,
  ) {
    signal.throwIfAborted();
    const url = new URL(path, this.config.origin);
    url.search = new URLSearchParams(params).toString();
    const headers: Record<string, string> = {
      Accept: path === '/api/log/export' ? 'application/x-ndjson' : 'application/json',
      'Accept-Language': 'en',
      Authorization: `Bearer ${this.config.pat}`,
    };
    const response = await this.fetcher(url, {
      headers,
      method: 'GET',
      signal,
      redirect: 'manual',
    });
    if (response.status !== 200) {
      void response.body?.cancel().catch(() => undefined);
      throw new GatewayError(statusError(response));
    }
    return response;
  }

  async detail(
    requestId: string,
    page: number,
    pageSize: number,
    budget: GatewayBudget,
    signal: AbortSignal,
  ) {
    const response = await this.get(
      '/api/log/',
      { request_id: requestId, p: String(page), page_size: String(pageSize) },
      signal,
    );
    const data = await json(response, budget, signal);
    if (data.success !== true) throw businessError(data);
    const values = object(data.data);
    const total = count(values.total);
    const items = Array.isArray(values.items)
      ? values.items
      : values.items === null && total === 0
        ? []
        : undefined;
    if (
      total === null ||
      values.page !== page ||
      values.page_size !== pageSize ||
      !items ||
      items.length !== Math.max(0, Math.min(pageSize, total - (page - 1) * pageSize))
    )
      throw new GatewayError('protocol_error');
    return { rows: items.map(gatewayRow), more: total > page * pageSize, total };
  }

  async export(
    window: GatewayWindow,
    type: GatewayLogType,
    budget: GatewayBudget,
    signal: AbortSignal,
  ) {
    const response = await this.get(
      '/api/log/export',
      {
        type: String(type),
        start_timestamp: String(window.from),
        end_timestamp: String(window.to - 1),
      },
      signal,
    );
    if (mime(response) === 'application/json') {
      throw businessError(await json(response, budget, signal));
    }
    if (mime(response) !== 'application/x-ndjson') {
      void response.body?.cancel().catch(() => undefined);
      throw new GatewayError('protocol_error');
    }
    const events: AuditEvent[] = [];
    let terminal = false;
    let size = 0;
    let rowCount = 0;
    const line = new Uint8Array(lineLimit);
    const append = (value: Uint8Array) => {
      if (size + value.byteLength > lineLimit) throw new GatewayError('limit');
      line.set(value, size);
      size += value.byteLength;
    };
    const accept = () => {
      if (terminal) throw new GatewayError('protocol_error');
      const data = object(parse(line.subarray(0, size)));
      size = 0;
      if ('success' in data) {
        if (data.success !== true) throw businessError(data);
        if (object(data.data).count !== rowCount) throw new GatewayError('protocol_error');
        terminal = true;
        return;
      }
      if (budget.rows === 0) throw new GatewayError('limit');
      budget.rows--;
      rowCount++;
      const row = gatewayRow(data);
      if (row.type !== type || row.createdAt < window.from || row.createdAt >= window.to)
        throw new GatewayError('protocol_error');
      const event = auditEvent(row, type);
      if (event) events.push(event);
    };
    for await (const part of chunks(response, budget, signal)) {
      let start = 0;
      for (let index = part.indexOf(10); index !== -1; index = part.indexOf(10, start)) {
        append(part.subarray(start, index));
        accept();
        start = index + 1;
      }
      append(part.subarray(start));
    }
    if (size) accept();
    if (!terminal) throw new GatewayError('protocol_error');
    return { events, rowCount };
  }
}
