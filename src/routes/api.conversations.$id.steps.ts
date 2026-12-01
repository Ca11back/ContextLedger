import { createFileRoute } from '@tanstack/react-router';
import { conversationHttp } from '../server/conversation-api';
import { ledger } from '../server/runtime';

export const Route = createFileRoute('/api/conversations/$id/steps')({
  server: {
    handlers: {
      GET: ({ request, params }) => conversationHttp(request, ledger(), 'steps', params.id),
    },
  },
});
