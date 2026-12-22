import { useQuery } from '@tanstack/react-query';
import type { AttachmentList } from '../attachment-contracts';
import { archiveLabel } from '../client/attachment-label';
import { bytes, dateTime } from '../client/format';
import { readJson } from '../client/queries';
import { ErrorState } from './Feedback';

const reasonLabels = {
  reference: '仅记录引用',
  disabled: '仅记录信息',
  size: '文件为空或超出大小限制',
  budget: '超出本次采集预算',
  unmatched: '未能关联上传',
  failed: '采集失败',
  untrusted: '未配置或不符合下载策略',
  invalid: '无法识别文件',
  quota: '归档空间不足',
};
const origins = {
  ingress: '上传表单',
  egress: '上游请求',
  inline: '响应内嵌',
  download: '结果链接',
  reference: '引用',
};

export function Attachments({ recordId, folded = false }: { recordId: number; folded?: boolean }) {
  const base = '/api/attachments/' + recordId;
  const query = useQuery({
    queryKey: ['attachments', recordId],
    queryFn: ({ signal }) => readJson<AttachmentList>(base, signal),
    refetchInterval: (query) => (query.state.data?.pending ? 2500 : false),
    gcTime: 0,
  });
  if (query.isError) return <ErrorState error={query.error} retry={() => void query.refetch()} />;
  if (!query.data) return null;
  if (query.data.pending)
    return (
      <p role="status" className="small muted">
        正在处理附件…
      </p>
    );
  if (!query.data.items.length) return null;
  const content = (
    <section className="ledger-attachments" aria-label="请求附件">
      <strong>附件 · {query.data.items.length}</strong>
      {query.data.items.map((item) => {
        const href = base + '/' + item.ordinal;
        const label = item.name || item.mime || '附件 ' + (item.ordinal + 1);
        const archive = archiveLabel(item);
        return (
          <div key={item.ordinal} className="ledger-attachment">
            {item.preview && (
              <a
                href={href + '?preview'}
                target="_blank"
                rel="noreferrer"
                aria-label={'查看大图 ' + label}
              >
                <img loading="lazy" src={href + '?thumb'} alt={label} />
              </a>
            )}
            <div>
              <div>
                {item.direction === 'input' ? '输入' : '输出'} · {origins[item.origin]} · {label}
              </div>
              <div className="muted small">
                {item.reason ? reasonLabels[item.reason] : archive.label}
                {item.size !== undefined && ' · ' + bytes(item.size)}
                {archive.copy && item.storedBytes !== undefined && ' → ' + bytes(item.storedBytes)}
                {item.downloadedAt && ' · CL 下载于 ' + dateTime(item.downloadedAt)}
              </div>
              {item.storedHash && (
                <a className="link small" href={href} download>
                  下载{archive.copy ? '审计副本' : '原件'}
                </a>
              )}
              {(item.path || item.originalHash) && (
                <details className="small muted">
                  <summary>来源与校验</summary>
                  {item.path && <div>{item.path}</div>}
                  {item.originalHash && (
                    <div>
                      原件 SHA-256 <code>{item.originalHash}</code>
                    </div>
                  )}
                  {archive.copy && (
                    <div>
                      副本 SHA-256 <code>{item.storedHash}</code>
                    </div>
                  )}
                </details>
              )}
              {archive.note && <div className="muted small">{archive.note}</div>}
            </div>
          </div>
        );
      })}
    </section>
  );
  return folded ? (
    <details className="request-attachment-list">
      <summary>本次请求携带的附件（含历史） · {query.data.items.length}</summary>
      {content}
    </details>
  ) : (
    content
  );
}
