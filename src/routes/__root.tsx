import { type QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createRootRouteWithContext, HeadContent, Outlet, Scripts } from '@tanstack/react-router';
import brandMark from '../assets/brand/contextledger-mark-128.png';
import { ActivityReturnProvider } from '../components/ActivityReturn';
import { SearchProvider } from '../components/BodySearch';
import '@fontsource/ibm-plex-mono/latin-400.css';
import '@fontsource/ibm-plex-mono/latin-600.css';
import '../styles.css';
import '../workspace-content.css';
export const Route = createRootRouteWithContext<{ queryClient: QueryClient }>()({
  head: () => ({
    links: [
      {
        rel: 'icon',
        href: brandMark,
        type: 'image/png',
      },
    ],
    meta: [{ charSet: 'utf-8' }, { title: 'ContextLedger' }],
  }),
  component: Root,
});
function Root() {
  const { queryClient } = Route.useRouteContext();
  return (
    <html lang="zh-CN">
      <head>
        <HeadContent />
      </head>
      <body>
        <QueryClientProvider client={queryClient}>
          <SearchProvider>
            <ActivityReturnProvider>
              <Outlet />
            </ActivityReturnProvider>
          </SearchProvider>
        </QueryClientProvider>
        <Scripts />
      </body>
    </html>
  );
}
