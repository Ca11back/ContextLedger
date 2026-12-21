import { object } from '../contracts';
import { privateHeaders, requireAdmin } from './auth';
import { failure, LedgerError } from './errors';
import type { GatewayAudit } from './gateway-audit';
import type { GatewayDetail } from './gateway-detail';
import { readBounded } from './http';
import { boundedJson, integer } from './read-api';
import type { Ledger } from './storage';

export async function gatewayLogHttp(
  request: Request,
  store: Ledger,
  detail: GatewayDetail,
  id: string,
) {
  const started = performance.now();
  try {
    requireAdmin(request, store.config);
    const result = await detail.lookup(integer(id, 0, 1), request.signal);
    return privateHeaders(Response.json(boundedJson(result)));
  } catch (error) {
    return privateHeaders(
      failure(error, { endpoint: 'gateway_log', phase: 'response', started }, request.signal),
    );
  }
}

async function comparisonWindow(request: Request) {
  const site = request.headers.get('sec-fetch-site');
  const origin = request.headers.get('origin');
  if (site ? site !== 'same-origin' : origin && origin !== new URL(request.url).origin)
    throw new LedgerError(403, 'same_origin_required');
  const mime = request.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase();
  if (mime !== 'application/json') throw new LedgerError(415, 'json_required');
  const raw = await readBounded(request, 1024);
  let window: ReturnType<typeof object>;
  try {
    window = object(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(raw)));
  } catch {
    throw new LedgerError(400, 'invalid_gateway_window');
  }
  if (
    typeof window.from !== 'number' ||
    typeof window.to !== 'number' ||
    Object.keys(window).length !== 2
  )
    throw new LedgerError(400, 'invalid_gateway_window');
  return { from: window.from, to: window.to };
}

export async function gatewayAuditHttp(request: Request, store: Ledger, audit: GatewayAudit) {
  const started = performance.now();
  try {
    requireAdmin(request, store.config);
    const result =
      request.method === 'POST'
        ? await audit.compare(await comparisonWindow(request), request.signal)
        : await audit.view();
    return privateHeaders(Response.json(boundedJson(result)));
  } catch (error) {
    return privateHeaders(
      failure(error, { endpoint: 'gateway_audit', phase: 'response', started }, request.signal),
    );
  }
}
