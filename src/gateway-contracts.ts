export type GatewayLogType = 2 | 5;
export type GatewayFailure = 'forbidden' | 'timeout' | 'busy' | 'protocol_error' | 'unavailable';
export type GatewayScope = 'request' | 'realtime_connection' | 'async_task';

export interface GatewayPluginStep {
  plugin: string;
  stage: 'ingress' | 'request' | 'outbound' | 'reply' | 'egress';
  action?: 'continue' | 'reject' | 'fail' | 'stop' | 'unchecked';
  effects?: number;
  changes?: number;
  masked?: number;
}

export interface GatewayLogDiagnostic {
  requestPath?: string;
  requestPlugins?: { steps: GatewayPluginStep[]; truncated: boolean };
  upstreamRequestId?: string;
  upstreamModel?: string;
  responseModel?: string;
  errorCode?: string;
  errorType?: string;
  statusCode?: number;
  billingSource?: 'wallet' | 'subscription';
  firstResponseMs?: number;
  streamStatus?: string;
  streamEndReason?: string;
  responseStatus?: string;
  streamErrorCount?: number;
  cacheTokens?: number;
  cacheWriteTokens?: number;
  modelRatio?: number;
  completionRatio?: number;
  groupRatio?: number;
  subscriptionConsumed?: number;
  channelAttempts?: number[];
  otherMalformed: boolean;
}

export interface GatewayLogEvent {
  type: GatewayLogType;
  createdAt: number;
  quota: number | null;
  model: string | null;
  channelId: number | null;
  channelName: string | null;
  durationSeconds: number | null;
  promptTokens: number | null;
  completionTokens: number | null;
  diagnostic: GatewayLogDiagnostic | null;
}

export interface GatewayLogResult {
  status:
    | 'ok'
    | 'empty'
    | 'disabled'
    | 'missing_request_id'
    | 'identity_unverified'
    | 'partial'
    | GatewayFailure;
  source: string;
  checkedAt: number | null;
  scope: GatewayScope;
  events: GatewayLogEvent[];
  /** New API quota minus the archived quota, for directly comparable events. */
  difference: { quota: number } | null;
  issue?: GatewayFailure | 'limit' | 'identity_unverified';
}

export interface GatewayWindow {
  from: number;
  to: number;
}

export type GatewayAuditReason =
  | 'unknown_path'
  | 'unknown_scope'
  | 'unverified_identity'
  | 'zero_output'
  | 'error_log';

export interface GatewayAuditCandidate {
  requestId: string;
  userId: number | null;
  tokenId: number | null;
  createdAt: number;
  eventCount: number;
  types: GatewayLogType[];
  status: 'pending_verification' | 'upload_pending' | 'known_deleted';
  reason: GatewayAuditReason;
}

export interface GatewayAuditResult {
  status: 'idle' | 'ok' | 'partial' | 'disabled' | GatewayFailure;
  source: string;
  checkedAt: number | null;
  runOrigin: 'manual' | 'scheduled' | null;
  scheduleEnabled: boolean;
  window: GatewayWindow | null;
  coverage: (GatewayWindow & { types: GatewayLogType[] })[];
  continuousThrough: number | null;
  consumption: 'observed' | 'unknown' | 'confirmed_disabled';
  consumptionConfirmedAt: number | null;
  candidates: GatewayAuditCandidate[];
  truncated: boolean;
  limits: { retentionSeconds: number; candidates: number };
  gaps: (GatewayWindow & { reason: 'saturated' | 'pending' })[];
  issue?: GatewayFailure | 'limit' | 'storage_budget';
}
