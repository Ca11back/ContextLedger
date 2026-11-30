import '@tanstack/react-start/server-only';
import { loadConfig } from './config';
import { type DiagnosticEndpoint, failureDiagnostic } from './diagnostics';
import { Ledger } from './storage';
import { Transport } from './transport';

const state = globalThis as typeof globalThis & {
  contextLedger?: Ledger;
  contextLedgerTransport?: Transport;
  contextLedgerTimer?: ReturnType<typeof setInterval>;
};
export function ledger() {
  state.contextLedger ??= new Ledger(loadConfig());
  return state.contextLedger;
}
export function transport() {
  state.contextLedgerTransport ??= new Transport(ledger());
  return state.contextLedgerTransport;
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
}
