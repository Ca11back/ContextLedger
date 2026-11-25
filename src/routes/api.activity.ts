import { createFileRoute } from '@tanstack/react-router';
import { activityOverviewHttp } from '../server/activity-overview';
import { ledger } from '../server/runtime';

export const Route = createFileRoute('/api/activity')({
  server: {
    handlers: {
      GET: ({ request }) => activityOverviewHttp(request, ledger()),
    },
  },
});
