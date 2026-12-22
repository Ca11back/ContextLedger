import { createStartHandler, defaultStreamHandler } from '@tanstack/react-start/server';
import {
  attachmentExcerpt,
  conversationAttachments,
  messageAttachments,
} from './server/attachment-reader';
import { listAttachments, serveAttachment } from './server/attachments';
import { privateHeaders, requireAdmin } from './server/auth';
import { failure, LedgerError } from './server/errors';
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
    const { pathname: path, searchParams: params } = new URL(request.url);
    try {
      if (path === '/healthz' && request.method === 'GET') return privateHeaders(healthResponse());
      if (path === '/api/ingest' && request.method === 'POST')
        return ingestHttp(request, ledger(), transport());
      requireAdmin(request, ledger().config);
      startMaintenance();
      const match =
        /^\/api\/(attachments|conversation-attachments)\/([1-9]\d{0,14})(?:\/(\d{1,3}))?$/.exec(
          path,
        );
      if (match && request.method === 'GET') {
        const store = ledger(),
          id = Number(match[2]);
        const position = (key: string) => {
          const value = params.get(key) ?? '0';
          if (!/^\d{1,9}$/.test(value)) throw new LedgerError(400, 'invalid_attachment_position');
          return Number(value);
        };
        return privateHeaders(
          await store.db.read(request.signal, async () => {
            if (match[1] === 'conversation-attachments') {
              const digest = params.get('hash');
              if (match[3] !== undefined || (digest !== null && !/^[a-f0-9]{64}$/.test(digest)))
                throw new LedgerError(400, 'invalid_attachment_query');
              return Response.json(
                await conversationAttachments(store, id, position('offset'), digest),
              );
            }
            if (match[3] !== undefined) {
              const ordinal = Number(match[3]);
              if (params.has('excerpt'))
                return Response.json(await attachmentExcerpt(store, id, ordinal));
              return serveAttachment(
                store.db,
                id,
                ordinal,
                params.has('thumb') ? 'thumb' : params.has('preview'),
              );
            }
            if (params.has('message'))
              return Response.json(await messageAttachments(store, id, position('message')));
            return Response.json(await listAttachments(store.db, id));
          }),
        );
      }
      return privateHeaders(await start(request));
    } catch (error) {
      return privateHeaders(failure(error, { endpoint: 'server', phase: 'response', started }));
    }
  },
};
