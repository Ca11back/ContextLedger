import '@tanstack/react-start/server-only';
import { loadConfig } from './config';
import { type DiagnosticEndpoint, failureDiagnostic } from './diagnostics';
import { auditIntervalMs, GatewayAudit } from './gateway-audit';
import { GatewayClient } from './gateway-client';
import { GatewayDetail } from './gateway-detail';
import { Ledger } from './storage';
import { Transport } from './transport';

const state = globalThis as typeof globalThis & {
  contextLedger?: Ledger;
  contextLedgerTransport?: Transport;
  contextLedgerTimer?: ReturnType<typeof setInterval>;
  contextLedgerGateway?: { detail: GatewayDetail; audit: GatewayAudit };
  contextLedgerGatewayTimer?: ReturnType<typeof setInterval>;
};
export function ledger() {
  if (!state.contextLedger) {
    const config = loadConfig();
    state.contextLedger = new Ledger(config);
    if (config.gatewayIssue) {
      console.warn(
        JSON.stringify({ event: 'gateway_connection_disabled', code: config.gatewayIssue }),
      );
    }
  }
  return state.contextLedger;
}
export function transport() {
  state.contextLedgerTransport ??= new Transport(ledger());
  return state.contextLedgerTransport;
}
export function gateway() {
  if (!state.contextLedgerGateway) {
    const store = ledger();
    const client = store.config.gateway ? new GatewayClient(store.config.gateway) : undefined;
    state.contextLedgerGateway = {
      audit: new GatewayAudit(store, client),
      detail: new GatewayDetail(store, client),
    };
  }
  return state.contextLedgerGateway;
}
export function startMaintenance() {
  const store = ledger();
  state.contextLedgerTimer ??= setInterval(async () => {
    let endpoint: DiagnosticEndpoint = 'upload_maintenance';
    let started = performance.now();
    try {
      await transport().maintain();
      endpoint = 'storage_maintenance';
      started = performance.now();
      await store.maintain();
    } catch (error) {
      failureDiagnostic(error, { endpoint, phase: 'maintenance', started });
    }
  }, store.config.maintenanceMs);
  state.contextLedgerTimer.unref();
  if (store.config.gateway?.auditEnabled) {
    state.contextLedgerGatewayTimer ??= setInterval(async () => {
      const started = performance.now();
      try {
        await gateway().audit.tick();
      } catch (error) {
        failureDiagnostic(error, { endpoint: 'gateway_audit', phase: 'maintenance', started });
      }
    }, auditIntervalMs);
    state.contextLedgerGatewayTimer.unref();
  }
}
export async function shutdown() {
  clearInterval(state.contextLedgerTimer);
  clearInterval(state.contextLedgerGatewayTimer);
  await state.contextLedger?.close();
}
