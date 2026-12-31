// Only fixed codes and bounded numbers cross the diagnostic logging boundary.
const endpointNames = [
  'server',
  'ingest',
  'conversations',
  'detail',
  'models',
  'branches',
  'subagents',
  'turns',
  'interactions',
  'steps',
  'activity',
  'activity_overview',
  'fragments',
  'text',
  'requests',
  'request',
  'lookup',
  'body_search',
  'record_view',
  'metrics',
  'uploads',
  'upload_maintenance',
  'storage_maintenance',
  'gateway_log',
  'gateway_audit',
] as const;
export type DiagnosticEndpoint = (typeof endpointNames)[number];
export type IngestLimit =
  | 'active_upload_count'
  | 'reserved_bytes'
  | {
      reason: 'attachment_inbox_batches' | 'attachment_inbox_bytes';
      pendingBatches: number;
      pendingBytes: number;
    };
export type FailurePhase = 'authorization' | 'read' | 'receive' | 'response' | 'maintenance';
export const reportFailureContentType = 'application/vnd.contextledger.report-failure+json';
const reportFailurePhases = {
  profile_budget: 'prepare',
  manifest_budget: 'prepare',
  hash_unavailable: 'prepare',
  object_budget: 'prepare',
  unexpected: 'prepare',
  fetch_failed: 'upload',
  http_status: 'upload',
  invalid_ack: 'ack',
} as const;
export interface FailureContext {
  endpoint: DiagnosticEndpoint;
  phase: FailurePhase;
  started: number;
}

export function queryTimedOut(error: unknown) {
  return error instanceof Error && 'errno' in error && error.errno === '57014';
}
function errorCategory(error: unknown) {
  if (error instanceof Error && 'errno' in error) {
    const code = String(error.errno);
    if (code === '57014') return 'postgres_timeout';
    if (code.startsWith('23')) return 'postgres_constraint';
    if (code.startsWith('40')) return 'postgres_transaction';
    return 'postgres_error';
  }
  if (error instanceof RangeError) return 'range_error';
  if (error instanceof SyntaxError) return 'syntax_error';
  if (error instanceof TypeError) return 'type_error';
  return 'unexpected';
}
const statuses: Record<string, number | number[]> = {
  stored: 200,
  duplicate: 200,
  staged: 202,
  ingest_auth_required: 401,
  json_required: 415,
  empty_body: 400,
  invalid_envelope: 400,
  invalid_attachments: 400,
  invalid_report_diagnostic: 400,
  body_too_large: 413,
  upload_id_conflict: 409,
  ingestion_busy: 503,
  query_timeout: 503,
  object_changed_during_preparation: 503,
  maintenance_lease_lost: 503,
  record_exceeds_storage_budget: 507,
  storage_pressure: 507,
  invalid_wire: 400,
  unsupported_wire_version: 400,
  invalid_manifest: 400,
  inconsistent_length: [400, 409],
  envelope_length_mismatch: 400,
  invalid_hint: 400,
  invalid_priority: 400,
  invalid_objects: 400,
  invalid_object: 400,
  unrequested_object: 400,
  object_hash_mismatch: 400,
  envelope_too_large: 413,
  manifest_too_large: 413,
  staging_limit: 507,
  staging_pressure: 507,
  upload_expired: 410,
  upload_record_evicted: 410,
  upload_not_found: 404,
  object_integrity_error: 500,
  manifest_integrity_error: 500,
  body_integrity_error: 500,
  refcount_integrity_error: 500,
  internal_error: 500,
};
const bounded = (value: number, max: number) =>
  Number.isFinite(value) && value >= 0 ? Math.min(max, Math.floor(value)) : 0;
const phases: readonly FailurePhase[] = [
  'authorization',
  'read',
  'receive',
  'response',
  'maintenance',
];

export function failureDiagnostic(error: unknown, context?: FailureContext, ledger = false) {
  console.error(
    JSON.stringify({
      event: context?.phase === 'maintenance' ? 'maintenance_failed' : 'ledger_error',
      code: ledger ? 'ledger_failure' : queryTimedOut(error) ? 'query_timeout' : 'internal_error',
      endpoint: context && endpointNames.includes(context.endpoint) ? context.endpoint : 'server',
      phase: context && phases.includes(context.phase) ? context.phase : 'response',
      category: ledger ? 'ledger' : errorCategory(error),
      duration_ms: bounded(context ? performance.now() - context.started : 0, 86_400_000),
    }),
  );
}

function limitFields(code: string, limit?: IngestLimit) {
  if (code === 'staging_limit' && (limit === 'active_upload_count' || limit === 'reserved_bytes'))
    return { reason: limit };
  if (code === 'record_exceeds_storage_budget') return { reason: 'archive_budget' };
  if (
    code === 'storage_pressure' &&
    limit &&
    typeof limit === 'object' &&
    (limit.reason === 'attachment_inbox_batches' || limit.reason === 'attachment_inbox_bytes')
  )
    return {
      reason: limit.reason,
      pending_batches: bounded(limit.pendingBatches, 128),
      pending_bytes: bounded(limit.pendingBytes, 64 * 1024 * 1024),
    };
  return {};
}

export function ingestDiagnostic(
  status: number,
  code: string,
  receivedBytes: number,
  durationMs: number,
  limit?: IngestLimit,
) {
  const allowed = Object.hasOwn(statuses, code) ? statuses[code] : undefined;
  const safeCode =
    allowed !== undefined &&
    (Array.isArray(allowed) ? allowed.includes(status) : allowed === status)
      ? code
      : 'internal_error';
  console.info(
    JSON.stringify({
      event: 'ingest_outcome',
      status: safeCode === 'internal_error' ? 500 : status,
      code: safeCode,
      ...limitFields(safeCode, limit),
      received_bytes: bounded(receivedBytes, 1024 * 1024 * 1024),
      duration_ms: bounded(durationMs, 86_400_000),
    }),
  );
}

export function reportFailureDiagnostic(value: unknown) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const { phase, code, status } = value as Record<string, unknown>;
  if (typeof code !== 'string' || !Object.hasOwn(reportFailurePhases, code)) return false;
  if (phase !== reportFailurePhases[code as keyof typeof reportFailurePhases]) return false;
  const hasStatus = code === 'http_status';
  if (Object.keys(value).length !== (hasStatus ? 3 : 2)) return false;
  if (
    hasStatus &&
    (typeof status !== 'number' ||
      !Number.isInteger(status) ||
      status < 100 ||
      status > 599 ||
      status === 200 ||
      status === 202)
  ) {
    return false;
  }
  console.warn(
    JSON.stringify({ event: 'report_failed', phase, code, ...(hasStatus && { status }) }),
  );
  return true;
}
