import { useInfiniteQuery } from '@tanstack/react-query';
import { createContext, type ReactNode, useState } from 'react';
import type { BodySearchHit, BodySearchInput, BodySearchPage } from '../body-search-contracts';
import { dateTime } from '../client/format';
import { ApiError } from '../client/queries';
import type { AppSearch } from '../client/search';

// Never put the phrase, hit excerpt or continuation into the URL or browser history.
export const SearchSelection = createContext<{
  hit?: BodySearchHit;
  select: (value?: BodySearchHit) => void;
}>({ select: () => {} });
export function SearchProvider({ children }: { children: ReactNode }) {
  const [hit, select] = useState<BodySearchHit>();
  return <SearchSelection value={{ hit, select }}>{children}</SearchSelection>;
}

export function Highlight({ excerpt }: { excerpt: BodySearchHit['excerpt'] }) {
  const { text, start, matchStart, matchEnd } = excerpt;
  return (
    <>
      {text.slice(0, matchStart - start)}
      <mark>{text.slice(matchStart - start, matchEnd - start)}</mark>
      {text.slice(matchEnd - start)}
    </>
  );
}

export function BodyResults({
  search,
  query,
  open,
}: {
  search: AppSearch;
  query: string;
  open: (hit: BodySearchHit) => void;
}) {
  const { from, to, user, token, model, kind } = search;
  const input: BodySearchInput = { query, from, to, user, token, model, kind };
  const scoped = from !== undefined || to !== undefined || user || token || model || kind;
  const result = useInfiniteQuery({
    queryKey: ['body-search', input],
    initialPageParam: undefined as string | undefined,
    gcTime: 0,
    staleTime: 0,
    retry: false,
    queryFn: async ({ pageParam, signal }) => {
      // A backend page caps candidate reads and may be empty. Amortize short
      // scans but keep cancellation and a finite budget for sparse searches.
      const page: BodySearchPage = { rows: [], cursor: pageParam ?? null };
      for (let pass = 0; pass < 8; pass++) {
        const response = await fetch('/api/body-search', {
          method: 'POST',
          cache: 'no-store',
          credentials: 'same-origin',
          signal,
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ ...input, limit: 10, cursor: page.cursor ?? undefined }),
        });
        if (!response.ok) throw new ApiError(response.status);
        const data: BodySearchPage = await response.json();
        page.rows.push(...data.rows);
        page.cursor = data.cursor;
        if (!page.cursor || page.rows.length) break;
      }
      return page;
    },
    getNextPageParam: (page) => page.cursor,
  });
  const hits = result.data?.pages.flatMap((page) => page.rows) ?? [];
  return (
    <div className="body-results">
      <p className="muted small" role="status">
        {result.isPending
          ? '正在搜索正文…'
          : hits.length
            ? `${scoped ? '当前筛选 · ' : ''}${hits.length} 条匹配发言${result.hasNextPage ? ' · 还有更早记录' : ''}`
            : result.hasNextPage
              ? '已检索的发言中没有匹配项。'
              : result.isError
                ? ''
                : scoped
                  ? '当前筛选下没有匹配的发言。'
                  : '没有匹配的提问或答复。'}
      </p>
      <ul>
        {hits.map((hit) => (
          <li key={hit.messageId}>
            <button
              type="button"
              className="option body-hit"
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => open(hit)}
            >
              <span className="small muted">
                {hit.role === 'user'
                  ? '用户提问'
                  : hit.role === 'refusal'
                    ? '拒绝回答'
                    : '模型答复'}{' '}
                · 会话 #{hit.conversationId} · {dateTime(hit.at)}
                {hit.timeSource === 'received' ? '（收录）' : ''}
              </span>
              <span>
                {hit.excerpt.start > 0 ? '…' : ''}
                <Highlight excerpt={hit.excerpt} />
              </span>
            </button>
          </li>
        ))}
      </ul>
      {result.isError && (
        <p role="alert" className="danger">
          {result.error.message}
        </p>
      )}
      {(result.hasNextPage || result.isError) && (
        <button
          className="link small"
          type="button"
          disabled={result.isFetching}
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => void (result.hasNextPage ? result.fetchNextPage() : result.refetch())}
        >
          {result.isFetching ? '正在检索…' : result.isError ? '重试' : '继续搜索更早的发言'}
        </button>
      )}
    </div>
  );
}
