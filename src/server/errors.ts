import {
  type FailureContext,
  failureDiagnostic,
  queryTimedOut,
  type StagingLimitReason,
} from './diagnostics';

export class LedgerError extends Error {
  constructor(
    public status: number,
    public code: string,
    public reason?: StagingLimitReason,
  ) {
    super(code);
  }
}
export function failure(error: unknown, context?: FailureContext, signal?: AbortSignal): Response {
  if (signal?.aborted) return new Response(null, { status: 499 });
  if (error instanceof LedgerError) {
    if (error.status >= 500 && context?.endpoint !== 'ingest')
      failureDiagnostic(error, context, true);
    return Response.json({ error: error.code }, { status: error.status });
  }
  failureDiagnostic(error, context);
  if (queryTimedOut(error)) return Response.json({ error: 'query_timeout' }, { status: 503 });
  return Response.json({ error: 'internal_error' }, { status: 500 });
}
