import { createFileRoute } from '@tanstack/react-router';
import { boundedUploads } from '../server/conversation-api';
import { adminHttp } from '../server/http';
import { ledger, transport } from '../server/runtime';
export const Route = createFileRoute('/api/uploads')({
  server: {
    handlers: {
      GET: ({ request }) =>
        adminHttp(request, ledger(), 'uploads', async () =>
          boundedUploads(
            await transport().list(new URL(request.url).searchParams.get('state') === 'partial'),
          ),
        ),
    },
  },
});
