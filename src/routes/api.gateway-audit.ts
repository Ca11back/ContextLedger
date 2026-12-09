import { createFileRoute } from '@tanstack/react-router';
import { gatewayAuditHttp } from '../server/gateway-http';
import { gateway, ledger } from '../server/runtime';

export const Route = createFileRoute('/api/gateway-audit')({
  server: {
    handlers: {
      GET: ({ request }) => gatewayAuditHttp(request, ledger(), gateway().audit),
    },
  },
});
