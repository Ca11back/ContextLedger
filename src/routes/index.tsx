import { useQueryClient } from '@tanstack/react-query';
import {
  CatchBoundary,
  createFileRoute,
  type ErrorComponentProps,
  useRouter,
} from '@tanstack/react-router';
import { useCallback, useEffect, useState } from 'react';
import { conversationsQuery, requestsQuery } from '../client/queries';
import { type AppSearch, appSearchSchema, closeReader, validateAppSearch } from '../client/search';
import { modalOpen } from '../client/shortcuts';
import { CaughtError, EmptyState } from '../components/Feedback';
import { Icon } from '../components/Icon';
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

function CloseReader({ close }: { close: () => void }) {
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (
        event.key !== 'Escape' ||
        event.defaultPrevented ||
        event.isComposing ||
        event.repeat ||
        modalOpen() ||
        document.querySelector(':popover-open')
      )
        return;
      const target = event.target;
      if (
        target instanceof HTMLElement &&
        (target.isContentEditable || target.matches('input, textarea, select'))
      )
        return;
      event.preventDefault();
      close();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [close]);
  return (
    <button
      type="button"
      className="icon-button reader-close"
      aria-label="关闭阅读区"
      title="关闭阅读区 (Esc)"
      onClick={close}
    >
      <Icon name="close" size={18} />
    </button>
  );
}

function App() {
  const search = Route.useSearch();
  const navigate = Route.useNavigate();
  const client = useQueryClient();
  const [listVersion, setListVersion] = useState(0);
  const [readerVersion, setReaderVersion] = useState(0);
  const go = useCallback(
    (next: AppSearch) =>
      void navigate({ search: validateAppSearch({ ...next }), resetScroll: false }),
    [navigate],
  );
  const close = useCallback(() => {
    void navigate({ search: closeReader, resetScroll: false });
  }, [navigate]);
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
          {(search.c !== undefined || search.r !== undefined) && <CloseReader close={close} />}
          <CatchBoundary getResetKey={() => `${search.c}:${search.r}`} errorComponent={ReaderError}>
            {search.c !== undefined ? (
              <ConversationReader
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
                  按 J 打开第一条，也可以在上方搜索框粘贴 new-api 请求编号。
                </EmptyState>
              </div>
            )}
          </CatchBoundary>
        </main>
      </SplitWorkspace>
    </div>
  );
}
