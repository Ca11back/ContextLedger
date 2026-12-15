import { createFileRoute } from '@tanstack/react-router';
import { bodySearchHttp } from '../server/body-search';
import { ledger } from '../server/runtime';

export const Route = createFileRoute('/api/body-search')({
  server: {
    handlers: {
      POST: ({ request }) => bodySearchHttp(request, ledger()),
    },
  },
});
