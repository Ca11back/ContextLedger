import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { createContext, useContext, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type {
  Attachment,
  AttachmentEntry,
  AttachmentPage,
  MessageAttachments,
} from '../attachment-contracts';
import { archiveLabel } from '../client/attachment-label';
import { bytes } from '../client/format';
import { readJson } from '../client/queries';
import { EmptyState, ErrorState, Loading } from './Feedback';
import { Icon } from './Icon';

export const OpenAttachments = createContext<(() => void) | undefined>(undefined);
type FileRef = { recordId: number; item: Attachment };
function url({ recordId, item }: FileRef) {
  return `/api/attachments/${recordId}/${item.ordinal}`;
}
function name(item: Attachment) {
  return item.name || item.mime || '附件';
}
function Download({ file }: { file: FileRef }) {
  return (
    <a className="link small" download href={url(file)}>
      下载{archiveLabel(file.item).copy ? '审计副本' : '原件'}
    </a>
  );
}
function Excerpt({ file }: { file: FileRef }) {
  const query = useQuery({
    queryKey: ['attachment-excerpt', file.recordId, file.item.ordinal],
    queryFn: ({ signal }) => readJson<{ text: string }>(url(file) + '?excerpt', signal),
    enabled: file.item.origin === 'egress',
    gcTime: 0,
  });
  return query.data?.text ? (
    <p className="attachment-excerpt">随附消息 · {query.data.text}</p>
  ) : null;
}

function Lightbox({
  images,
  start,
  close,
}: {
  images: FileRef[];
  start: number;
  close: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [index, setIndex] = useState(start);
  const [zoom, setZoom] = useState(false);
  const file = images[index]!;
  const move = (delta: number) => {
    setZoom(false);
    setIndex((i) => (i + delta + images.length) % images.length);
  };
  useLayoutEffect(() => {
    dialog.current?.showModal();
  }, []);
  return (
    <dialog
      ref={dialog}
      className="image-lightbox"
      aria-label="图片预览"
      onClose={close}
      onKeyDown={(event) => {
        if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
          event.preventDefault();
          move(event.key === 'ArrowLeft' ? -1 : 1);
        }
      }}
    >
      <header className="activity-dialog-head">
        <strong>{file.item.name || '图片预览'}</strong>
        <Download file={file} />
        <button
          type="button"
          className="icon-button"
          aria-label="关闭图片预览"
          onClick={() => dialog.current?.close()}
        >
          <Icon name="close" size={20} />
        </button>
      </header>
      <div className="image-canvas" key={url(file)}>
        <button
          type="button"
          className={zoom ? 'natural' : ''}
          onClick={() => setZoom((v) => !v)}
          aria-label={zoom ? '适应窗口' : '按原尺寸查看'}
        >
          <img alt={name(file.item)} src={url(file) + '?preview'} />
        </button>
      </div>
      <footer>
        <Excerpt file={file} />
        {images.length > 1 && (
          <div className="image-switch">
            <button
              type="button"
              aria-label="上一张"
              className="icon-button"
              onClick={() => move(-1)}
            >
              <Icon name="left" />
            </button>
            <span aria-live="polite">
              {index + 1} / {images.length}
            </span>
            <button
              type="button"
              aria-label="下一张"
              className="icon-button"
              onClick={() => move(1)}
            >
              <Icon name="right" />
            </button>
          </div>
        )}
      </footer>
    </dialog>
  );
}

function useGallery(id: number, digest?: string) {
  return useInfiniteQuery({
    queryKey: ['conversation-attachments', id, digest],
    queryFn: ({ signal, pageParam }) =>
      readJson<AttachmentPage>(
        `/api/conversation-attachments/${id}?offset=${pageParam}${digest ? '&hash=' + digest : ''}`,
        signal,
      ),
    initialPageParam: 0,
    getNextPageParam: (page) => page.next,
    gcTime: 0,
  });
}

function More({ query }: { query: ReturnType<typeof useGallery> }) {
  return query.hasNextPage ? (
    <button
      type="button"
      className="link small"
      disabled={query.isFetching}
      onClick={() => void query.fetchNextPage()}
    >
      {query.isFetchNextPageError ? '重试加载' : query.isFetching ? '加载中…' : '加载更多'}
    </button>
  ) : null;
}

function Sources({ id, digest }: { id: number; digest: string }) {
  const query = useGallery(id, digest);
  if (query.isPending) return <Loading label="正在读取来源…" />;
  if (!query.data) return <ErrorState error={query.error!} retry={() => void query.refetch()} />;
  return (
    <div className="attachment-sources">
      {query.data.pages
        .flatMap((page) => page.entries)
        .map((file) => (
          <div key={url(file)}>
            <a
              className="link"
              href={`/?tab=requests&r=${file.recordId}`}
              target="_blank"
              rel="noreferrer"
            >
              请求 {file.turn}
              {file.compaction ? '（上下文压缩）' : ''}
            </a>
            <span> · {file.item.direction === 'output' ? '模型输出' : '输入'} · </span>
            <Download file={file} />
            <div className="mono muted">{file.item.path || file.item.name}</div>
          </div>
        ))}
      <More query={query} />
    </div>
  );
}

function Provenance({ id, entry }: { id: number; entry: AttachmentEntry }) {
  const [open, setOpen] = useState(false);
  return (
    <details
      className="attachment-provenance small"
      onToggle={(e) => setOpen(e.currentTarget.open)}
    >
      <summary>
        {entry.count === 0
          ? entry.compactions === 1
            ? `仅见于请求 ${entry.turn}（上下文压缩）`
            : `仅见于 ${entry.compactions} 个上下文压缩请求`
          : entry.count === 1
            ? `来源 · 请求 ${entry.turn}`
            : `${entry.count} 个请求 · 首次 ${entry.firstTurn} / 最近 ${entry.lastTurn}`}
      </summary>
      {open && <Sources id={id} digest={entry.item.originalHash!} />}
    </details>
  );
}

function Tiles({
  files,
  conversation,
}: {
  files: (FileRef | AttachmentEntry)[];
  conversation?: number;
}) {
  const [viewer, setViewer] = useState<{ images: FileRef[]; start: number }>();
  const images = files.filter((file) => file.item.preview);
  return (
    <>
      <div className="attachment-tiles">
        {files.map((file) => {
          const { item } = file;
          const archive = archiveLabel(item);
          const entry = 'count' in file ? file : null;
          const label =
            item.name || (item.preview ? `图片 ${images.indexOf(file) + 1}` : name(item));
          return (
            <div key={url(file)} className="attachment-tile">
              {item.preview ? (
                <button
                  type="button"
                  className="attachment-thumb"
                  aria-label={`放大 ${label}`}
                  onClick={() => setViewer({ images, start: images.indexOf(file) })}
                >
                  <img src={url(file) + '?thumb'} alt={label} loading="lazy" decoding="async" />
                </button>
              ) : (
                <div className="attachment-file">
                  <Icon name="requests" size={22} />
                  <strong>{label}</strong>
                </div>
              )}
              <div className="attachment-caption small">
                <span>{archive.label}</span>
                <Download file={file} />
              </div>
              <p className="muted small">
                {entry?.input && entry.output ? '输入与模型输出 · ' : entry?.input ? '输入 · ' : ''}
                {item.preview ? item.name || item.preview.slice(6).toUpperCase() : item.mime}
                {item.size !== undefined &&
                  ` · ${bytes(archive.copy ? (item.storedBytes ?? item.size) : item.size)}`}
              </p>
              {archive.note && <p className="muted small">{archive.note}</p>}
              {item.changed && (
                <p className="muted small">网关发出的格式或大小与客户端上报的不同</p>
              )}
              {conversation && entry && <Provenance id={conversation} entry={entry} />}
            </div>
          );
        })}
      </div>
      {viewer && <Lightbox {...viewer} close={() => setViewer(undefined)} />}
    </>
  );
}

export function ConversationAttachments({ id }: { id: number }) {
  const query = useGallery(id);
  if (query.isPending) return <Loading label="正在读取附件…" />;
  if (!query.data) return <ErrorState error={query.error!} retry={() => void query.refetch()} />;
  const files = query.data.pages.flatMap((page) => page.entries);
  if (!files.length) return <EmptyState title="这段会话暂无已归档附件" />;
  return (
    <div className="conversation-files">
      <p className="muted small">
        按原件合并，优先展示最近的普通请求。上下文压缩保留在来源中，不计入普通请求数。
      </p>
      <Tiles files={files} conversation={id} />
      <More query={query} />
    </div>
  );
}

export function InlineAttachments({ messageId, label }: { messageId: string; label: string }) {
  const open = useContext(OpenAttachments);
  const root = useRef<HTMLDivElement>(null);
  const [near, setNear] = useState(false);
  useEffect(() => {
    if (!root.current || typeof IntersectionObserver === 'undefined') {
      setNear(true);
      return;
    }
    const observer = new IntersectionObserver(
      (records) => {
        if (records.some((r) => r.isIntersecting)) {
          setNear(true);
          observer.disconnect();
        }
      },
      { rootMargin: '240px' },
    );
    observer.observe(root.current);
    return () => observer.disconnect();
  }, []);
  const [, id, index] = /^(\d+):input:(\d+)$/.exec(messageId) ?? [];
  const query = useQuery({
    queryKey: ['inline-attachments', messageId],
    queryFn: ({ signal }) =>
      readJson<MessageAttachments>(`/api/attachments/${id}?message=${index}`, signal),
    enabled: near && !!id,
    refetchInterval: (q) => (q.state.data?.pending ? 2500 : false),
    gcTime: 0,
  });
  const data = query.data;
  const found = data && data.items.length > 0;
  return (
    <div ref={root} className="inline-attachments">
      {found && (
        <>
          <div className="small muted">
            {data.laterTurn ? (
              <>
                请求{' '}
                <a
                  target="_blank"
                  rel="noreferrer"
                  className="link"
                  href={`/?tab=requests&r=${data.recordId}`}
                >
                  {data.laterTurn}
                </a>
                {data.laterRequestKind === 'compaction' ? '（上下文压缩）携带' : ' 后来携带'}
                的图片，无法确认与最初发送的一致。
              </>
            ) : (
              '随这条消息由网关发出'
            )}
          </div>
          <Tiles files={data.items.map((item) => ({ item, recordId: data.recordId }))} />
        </>
      )}
      {(!found || data.incomplete) && (
        <div className="attachment-status small muted">
          {query.isError ? (
            <button type="button" className="link" onClick={() => void query.refetch()}>
              附件读取失败，重试
            </button>
          ) : !near || query.isLoading || data?.pending ? (
            `正在读取${label}…`
          ) : found ? (
            '部分附件无法直接显示'
          ) : (
            `此处${label}无法直接显示`
          )}
          {open && (
            <button className="link" type="button" onClick={open}>
              在会话附件中查找
            </button>
          )}
        </div>
      )}
    </div>
  );
}
