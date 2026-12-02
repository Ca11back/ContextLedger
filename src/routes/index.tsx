import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  CatchBoundary,
  createFileRoute,
  type ErrorComponentProps,
  Navigate,
  useRouter,
} from '@tanstack/react-router';
import { useCallback, useState } from 'react';
import { conversationsQuery, readingLocationQuery, requestsQuery } from '../client/queries';
import { type AppSearch, appSearchSchema, openAt, validateAppSearch } from '../client/search';
import { CaughtError, EmptyState, Loading } from '../components/Feedback';
import { ConversationList, RequestList } from '../components/Lists';
import { ConversationReader, RequestReader } from '../components/Reader';
import { SplitWorkspace } from '../components/SplitWorkspace';
import { TopBar } from '../components/TopBar';

export const Route = createFileRoute('/')({
  ssr: false,
  validateSearch: appSearchSchema,
  component: App,
  errorComponent: AppError,
});

/** Route backstop: anything the reader boundary did not contain. */
function AppError({ error, reset }: ErrorComponentProps) {
  const router = useRouter();
  return (
    <div className="app-error">
      <CaughtError
        title="页面出错了"
        error={error}
        reset={() => {
          reset();
          void router.invalidate();
        }}
      />
    </div>
  );
}

function ReaderError({ error, reset }: ErrorComponentProps) {
  return (
    <div className="reader-empty">
      <CaughtError title="阅读区出错了，左侧列表仍可使用" error={error} reset={reset} />
    </div>
  );
}

function LocatedConversationReader({ id, search }: { id: number; search: AppSearch }) {
  const location = useQuery(readingLocationQuery(id, search.t));
  if (location.isPending) return <Loading label="正在定位会话…" />;
  if (location.data) {
    const { conversationId, turnIndex, recordId } = location.data;
    const turn = turnIndex ?? undefined;
    if (conversationId === null) {
      return (
        <Navigate
          to="/"
          replace
          search={{ ...search, tab: 'requests', c: undefined, t: undefined, r: recordId }}
        />
      );
    }
    if (conversationId !== id || turn !== search.t)
      return <Navigate to="/" replace search={openAt(search, conversationId, turn)} />;
  }
  return <ConversationReader id={id} search={search} />;
}

function App() {
  const search = Route.useSearch();
  const navigate = Route.useNavigate();
  const client = useQueryClient();
  const [listVersion, setListVersion] = useState(0);
  const [readerVersion, setReaderVersion] = useState(0);
  const go = useCallback(
    (next: AppSearch) => void navigate({ search: validateAppSearch({ ...next }) }),
    [navigate],
  );
  const firstPage = (search.tab === 'requests' ? requestsQuery : conversationsQuery)(search);
  const refresh = () => {
    for (const key of ['conversations', 'requests'])
      void client.invalidateQueries({ queryKey: [key], refetchType: 'none' });
    void client.refetchQueries({ queryKey: firstPage.queryKey, type: 'active', exact: true });
    for (const key of ['metrics', 'uploads']) void client.invalidateQueries({ queryKey: [key] });
    setListVersion((version) => version + 1);
  };
  const listKey = firstPage.queryKey[1];
  return (
    <div className="app">
      <TopBar
        search={search}
        go={go}
        refresh={refresh}
        revisitTurn={() => setReaderVersion((version) => version + 1)}
      />
      <SplitWorkspace
        tab={search.tab === 'requests' ? 'requests' : 'conversations'}
        list={
          search.tab === 'requests' ? (
            <RequestList resetKey={`${listVersion}:${listKey}`} search={search} go={go} />
          ) : (
            <ConversationList resetKey={`${listVersion}:${listKey}`} search={search} go={go} />
          )
        }
      >
        <main className="reader">
          <CatchBoundary getResetKey={() => `${search.c}:${search.r}`} errorComponent={ReaderError}>
            {search.c !== undefined ? (
              <LocatedConversationReader
                key={`${search.c}:${readerVersion}`}
                id={search.c}
                search={search}
              />
            ) : search.r !== undefined ? (
              <RequestReader key={search.r} recordId={search.r} search={search} />
            ) : (
              <div className="reader-empty">
                <EmptyState
                  title={search.tab === 'requests' ? '选择一条请求' : '选一段会话开始阅读'}
                >
                  也可以把 new-api 后台的请求编号粘贴到上方搜索框，直接定位请求。
                </EmptyState>
              </div>
            )}
          </CatchBoundary>
        </main>
      </SplitWorkspace>
    </div>
  );
}
