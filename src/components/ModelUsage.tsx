import { useInfiniteQuery } from '@tanstack/react-query';
import { archivedCostLabel, count } from '../client/format';
import { modelUsageQuery } from '../client/queries';
import { ErrorState, Loading } from './Feedback';

export function ModelUsage({ id }: { id: number }) {
  const query = useInfiniteQuery(modelUsageQuery(id));
  if (query.isPending) return <Loading label="正在读取模型用量…" />;
  if (!query.data) return <ErrorState error={query.error} retry={() => void query.refetch()} />;
  const searches = query.data.pages[0]?.searches;
  return (
    <div className="model-usage">
      <table aria-label="按请求模型统计整段会话">
        <thead>
          <tr>
            <th scope="col">请求模型</th>
            <th scope="col">请求数</th>
            <th scope="col">总输入 Token</th>
            <th scope="col">输出 Token</th>
            <th scope="col">费用</th>
          </tr>
        </thead>
        <tbody>
          {query.data.pages
            .flatMap((page) => page.rows)
            .map((row) => (
              <tr key={row.model}>
                <th scope="row">
                  <bdi>{row.model || '未知模型'}</bdi>
                </th>
                <td>{count(row.archivedCost.requestCount)}</td>
                <td>{count(row.inputTotalTokens)}</td>
                <td>{count(row.outputTokens)}</td>
                <td className="cost">{archivedCostLabel(row.archivedCost)}</td>
              </tr>
            ))}
        </tbody>
      </table>
      {query.hasNextPage && (
        <button
          type="button"
          className="load-more"
          disabled={query.isFetchingNextPage}
          onClick={() => void query.fetchNextPage()}
        >
          {query.isFetchingNextPage
            ? '正在载入…'
            : query.isFetchNextPageError
              ? '重试载入'
              : '更多模型'}
        </button>
      )}
      {searches && (
        <p className="note">
          另有 {count(searches.requestCount)} 条关联搜索，费用 {archivedCostLabel(searches)}
          ，已计入整段费用。
        </p>
      )}
    </div>
  );
}
