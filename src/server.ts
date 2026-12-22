import { createStartHandler, defaultStreamHandler } from '@tanstack/react-start/server';
import { listAttachments, serveAttachment } from './server/attachments';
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
    ledger().attachments.wake();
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
      const match = /^\/api\/attachments\/([1-9]\d{0,14})(?:\/(\d{1,3}))?$/.exec(path);
      if (match && request.method === 'GET') {
        const db = ledger().db,
          id = Number(match[1]);
        return privateHeaders(
          await db.read(request.signal, async () =>
            match[2] === undefined
              ? Response.json(await listAttachments(db, id))
              : serveAttachment(
                  db,
                  id,
                  Number(match[2]),
                  new URL(request.url).searchParams.has('preview'),
                ),
          ),
        );
      }
      return privateHeaders(await start(request));
    } catch (error) {
      return privateHeaders(failure(error, { endpoint: 'server', phase: 'response', started }));
    }
  },
};
