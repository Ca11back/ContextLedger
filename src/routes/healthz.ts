import { createFileRoute } from '@tanstack/react-router';
import { healthResponse } from '../server/health';
import { ledger } from '../server/runtime';

export const Route = createFileRoute('/healthz')({
  server: {
    handlers: {
      GET: async () => {
        await ledger().db.ready();
        return healthResponse();
      },
    },
  },
});
