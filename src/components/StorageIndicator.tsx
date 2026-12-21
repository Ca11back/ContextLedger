import { useQuery } from '@tanstack/react-query';
import { useId, useState } from 'react';
import { civilDay } from '../client/activity';
import { bytes, count, dateTime } from '../client/format';
import { storageDetailsQuery } from '../client/queries';
import type { StorageSummary } from '../client-contracts';
import { rotationStart, rotationTarget } from '../retention';

export function StorageIndicator({ stats }: { stats: StorageSummary }) {
  const id = useId();
  const [open, setOpen] = useState(false);
  const { data, isError } = useQuery({ ...storageDetailsQuery, enabled: open });
  const oldest = data?.oldest;
  const days =
    oldest == null ? null : Math.max(0, (civilDay(Date.now()) - civilDay(oldest)) / 86400000);
  return (
    <>
      <button type="button" popoverTarget={id} className="quota" title="查看归档容量与清理规则">
        归档 {bytes(stats.allocated)} / {bytes(stats.max)}
        <meter
          aria-label="归档用量"
          min={0}
          max={stats.max}
          value={Math.min(stats.allocated, stats.max)}
        />
        {stats.pressure === 'cleaning' && <span>正在自动清理</span>}
      </button>
      <div
        id={id}
        popover="auto"
        className="storage-details"
        onToggle={(e) => setOpen(e.newState === 'open')}
      >
        <strong>归档容量</strong>
        <dl>
          <dt>估算用量</dt>
          <dd>
            {bytes(stats.allocated)} / {bytes(stats.max)}
          </dd>
          <dt>已归档请求</dt>
          <dd>{count(stats.records)} 条</dd>
          {data && (
            <>
              <dt>最早收录</dt>
              <dd>
                {oldest == null ? '暂无记录' : dateTime(oldest)}
                {days !== null && <small>（{days === 0 ? '今天' : days + ' 天前'}）</small>}
              </dd>
              <dt>数据库占用</dt>
              <dd>{bytes(data.databaseBytes)}</dd>
            </>
          )}
        </dl>
        {!data && <p>{isError ? '暂时无法读取数据库详情' : '正在读取详情…'}</p>}
        <p>
          归档用量达到 {rotationStart}% 时，从最早收录的请求开始清理，直到用量降至 {rotationTarget}%
          或以下。{data?.maxAgeDays && <>最多保留 {data.maxAgeDays} 天。</>}
        </p>
        <p className="muted">
          归档按压缩内容、元数据和索引估算。数据库占用包含可复用空间，清理后可能不会立即下降，数值最多缓存
          10 分钟。
        </p>
      </div>
    </>
  );
}
