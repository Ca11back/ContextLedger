import { createStartHandler, defaultStreamHandler } from '@tanstack/react-start/server';
import { privateHeaders, requireAdmin } from './server/auth';
import { failure } from './server/errors';
import { healthResponse } from './server/health';
import { ingestHttp } from './server/http';
import { ledger, shutdown, startMaintenance, transport } from './server/runtime';

const start = createStartHandler(defaultStreamHandler);
export default {
  shutdown,
  async initialize() {
    await ledger().db.ready();
    startMaintenance();
  },
  async fetch(request: Request) {
    const started = performance.now();
    const path = new URL(request.url).pathname;
    try {
      if (path === '/healthz' && request.method === 'GET') return privateHeaders(healthResponse());
      if (path === '/api/ingest' && request.method === 'POST')
        return ingestHttp(request, ledger(), transport());
      requireAdmin(request, ledger().config);
      startMaintenance();
      return privateHeaders(await start(request));
    } catch (error) {
      return privateHeaders(failure(error, { endpoint: 'server', phase: 'response', started }));
    }
  },
};
