import { createFileRoute } from '@tanstack/react-router';
import { boundedJson } from '../server/conversation-api';
import { adminHttp } from '../server/http';
import { ledger, transport } from '../server/runtime';
export const Route = createFileRoute('/api/metrics')({
  server: {
    handlers: {
      GET: async ({ request }) => {
        const store = ledger();
        return await adminHttp(request, store, 'metrics', async () => {
          const view = new URL(request.url).searchParams.get('view');
          if (view === 'storage') return boundedJson(await store.storageDetails());
          return boundedJson(
            view === 'summary'
              ? {
                  ...(await store.storageSummary()),
                  partialUploads: await transport().partialCount(),
                }
              : await store.metrics(),
          );
        });
      },
    },
  },
});
