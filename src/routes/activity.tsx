import { useQueryClient } from '@tanstack/react-query';
import { createFileRoute } from '@tanstack/react-router';
import { validateOverviewSearch } from '../client/activity-overview';
import { activityOverviewQueryKey } from '../client/queries';
import { ActivityOverview } from '../components/ActivityOverview';
import { TopBar } from '../components/TopBar';

export const Route = createFileRoute('/activity')({
  ssr: false,
  validateSearch: validateOverviewSearch,
  head: () => ({ meta: [{ title: '活动总览 · ContextLedger' }] }),
  component: ActivityPage,
});

function ActivityPage() {
  const filters = Route.useSearch();
  const client = useQueryClient();
  const navigate = Route.useNavigate();
  return (
    <div className="app activity-app">
      <TopBar
        search={{}}
        go={(search) => void navigate({ to: '/', search })}
        activity
        refresh={() => {
          for (const queryKey of [activityOverviewQueryKey, ['metrics'], ['uploads']])
            void client.invalidateQueries({ queryKey });
        }}
      />
      <ActivityOverview
        filters={filters}
        update={(search) => void navigate({ search, replace: true, resetScroll: false })}
      />
    </div>
  );
}
