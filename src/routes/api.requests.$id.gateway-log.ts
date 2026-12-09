import { createFileRoute } from '@tanstack/react-router';
import { gatewayLogHttp } from '../server/gateway-http';
import { gateway, ledger } from '../server/runtime';

export const Route = createFileRoute('/api/requests/$id/gateway-log')({
  server: {
    handlers: {
      GET: ({ request, params }) => gatewayLogHttp(request, ledger(), gateway().detail, params.id),
    },
  },
});
