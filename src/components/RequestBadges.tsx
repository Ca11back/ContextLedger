import type { TurnSummary } from '../conversation-contracts';

type RequestStatus = Pick<TurnSummary, 'memory' | 'partial' | 'truncated' | 'failed'>;

export function RequestBadges({ request }: { request: RequestStatus }) {
  return (
    <>
      {request.memory && <span className="tag quiet">记忆任务</span>}
      {request.partial && <span className="tag quiet">回复不完整</span>}
      {request.truncated && <span className="tag quiet">采集截断</span>}
      {request.failed && <span className="tag danger">请求失败</span>}
    </>
  );
}
