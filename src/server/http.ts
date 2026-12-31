import { attachmentContentType, attachmentMaxBody } from './attachments';
import { privateHeaders, requireAdmin, requireIngest } from './auth';
import {
  type DiagnosticEndpoint,
  type FailurePhase,
  ingestDiagnostic,
  queryTimedOut,
  reportFailureContentType,
  reportFailureDiagnostic,
} from './diagnostics';
import { failure, LedgerError } from './errors';
import type { Ledger } from './storage';
import { SUPPORTED_WIRE_VERSIONS, Transport } from './transport';
export async function readBounded(
  request: Request,
  max: number,
  observe: (size: number) => void = () => undefined,
) {
  const length = Number(request.headers.get('content-length'));
  if (Number.isFinite(length) && length > max) throw new LedgerError(413, 'body_too_large');
  const reader = request.body?.getReader();
  if (!reader) throw new LedgerError(400, 'empty_body');
  let size = 0;
  const chunks: Uint8Array[] = [];
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.length;
      observe(size);
      if (size > max) {
        await reader.cancel();
        throw new LedgerError(413, 'body_too_large');
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks);
}
export async function ingestHttp(
  request: Request,
  store: Ledger,
  receiver: Transport = new Transport(store),
) {
  const started = performance.now();
  let receivedBytes = 0;
  const read = (max: number) =>
    readBounded(request, max, (size) => {
      receivedBytes = size;
    });
  let phase: FailurePhase = 'authorization';
  try {
    requireIngest(request, store.config);
    const contentType = (request.headers.get('content-type') ?? '').toLowerCase();
    phase = 'read';
    if (contentType.split(';', 1)[0]?.trim() === attachmentContentType) {
      await store.attachments.receive(() => read(attachmentMaxBody));
      return privateHeaders(new Response(null, { status: 202 }));
    }
    if (contentType.split(';', 1)[0]?.trim() === reportFailureContentType) {
      const bytes = await read(Math.min(256, store.config.maxBodyBytes));
      let diagnostic: unknown;
      try {
        diagnostic = JSON.parse(bytes.toString('utf8'));
      } catch {
        throw new LedgerError(400, 'invalid_report_diagnostic');
      }
      if (!reportFailureDiagnostic(diagnostic))
        throw new LedgerError(400, 'invalid_report_diagnostic');
      return privateHeaders(new Response(null, { status: 204 }));
    }
    if (!contentType.startsWith('application/json')) throw new LedgerError(415, 'json_required');
    const bytes = await read(store.config.maxBodyBytes);
    phase = 'receive';
    const result = await receiver.receive(bytes);
    phase = 'response';
    const status = result.state === 'complete' ? 200 : 202;
    ingestDiagnostic(
      status,
      result.state === 'complete' ? 'stored' : 'staged',
      receivedBytes,
      performance.now() - started,
    );
    return privateHeaders(Response.json(result, { status }));
  } catch (error) {
    const ledgerError = error instanceof LedgerError ? error : undefined;
    const response = privateHeaders(
      ledgerError?.code === 'unsupported_wire_version'
        ? Response.json(
            { error: ledgerError.code, supported: SUPPORTED_WIRE_VERSIONS },
            { status: ledgerError.status },
          )
        : failure(error, { endpoint: 'ingest', phase, started }),
    );
    ingestDiagnostic(
      response.status,
      ledgerError?.code ?? (queryTimedOut(error) ? 'query_timeout' : 'internal_error'),
      receivedBytes,
      performance.now() - started,
      ledgerError?.limit,
    );
    return response;
  }
}
export async function adminHttp(
  request: Request,
  store: Ledger,
  endpoint: DiagnosticEndpoint,
  action: () => unknown,
) {
  const started = performance.now();
  let phase: FailurePhase = 'authorization';
  try {
    requireAdmin(request, store.config);
    phase = 'read';
    const result = await store.db.read(request.signal, action, endpoint);
    phase = 'response';
    return privateHeaders(Response.json(result));
  } catch (error) {
    return privateHeaders(failure(error, { endpoint, phase, started }, request.signal));
  }
}
