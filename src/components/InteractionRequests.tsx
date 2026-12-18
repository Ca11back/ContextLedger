import { useInfiniteQuery } from '@tanstack/react-query';
import { useMemo, useState } from 'react';
import { clock, requestCostLabel } from '../client/format';
import { interactionRequestEvidenceQuery, interactionRequestsQuery } from '../client/queries';
import type { AppSearch } from '../client/search';
import { buildTranscript } from '../client/transcript';
import type { TurnSummary } from '../conversation-contracts';
import { ErrorState, Loading } from './Feedback';
import { Icon } from './Icon';
import { MessageList } from './Message';
import { RequestBadges } from './RequestBadges';
import { RequestModel } from './RequestModel';
import { TurnMetadata } from './RequestStep';

const evidenceLabels = {
  input: '请求输入',
  history: '携带历史',
} as const;

type RequestEvidenceProps = {
  id: number;
  interaction: number;
  turn: number;
  view: keyof typeof evidenceLabels;
  search: AppSearch;
};

function RequestEvidenceBody({ id, interaction, turn, view, search }: RequestEvidenceProps) {
  const query = useInfiniteQuery(interactionRequestEvidenceQuery(id, interaction, turn, view));
  const messages = useMemo(
    () =>
      buildTranscript(query.data?.pages.flatMap((page) => page.fragments) ?? [])[0]?.messages ?? [],
    [query.data],
  );
  const label = evidenceLabels[view];
  if (query.isPending) return <Loading label={`正在载入${label}…`} />;
  if (query.isError && !query.data)
    return <ErrorState error={query.error} retry={() => void query.refetch()} />;
  return (
    <div className="request-evidence-body">
      <MessageList
        messages={messages}
        pendingId={query.hasNextPage ? messages.at(-1)?.messageId : undefined}
        search={search}
      />
      {messages.length === 0 && !query.hasNextPage && <p className="note">未记录{label}。</p>}
      {query.hasNextPage && (
        <button
          type="button"
          className="link small"
          disabled={query.isFetching}
          onClick={() => void query.fetchNextPage({ cancelRefetch: false })}
        >
          {query.isFetchingNextPage
            ? '正在载入…'
            : `${query.isFetchNextPageError ? '重试' : '继续'}载入${label}`}
        </button>
      )}
    </div>
  );
}

function RequestEvidence(props: RequestEvidenceProps) {
  const [open, setOpen] = useState(false);
  return (
    <details className="request-evidence" onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary className="request-evidence-title link small">{evidenceLabels[props.view]}</summary>
      {open && <RequestEvidenceBody {...props} />}
    </details>
  );
}

function RequestDetails({
  id,
  interaction,
  turn,
  search,
  openRaw,
}: {
  id: number;
  interaction: number;
  turn: TurnSummary;
  search: AppSearch;
  openRaw: (recordId: number, title: string) => void;
}) {
  const [open, setOpen] = useState(false);
  return (
    <details
      className="interaction-request"
      onToggle={(event) => {
        if (event.currentTarget === event.target) setOpen(event.currentTarget.open);
      }}
    >
      <summary className="request-summary">
        <Icon name="down" size={13} />
        <strong>请求 {turn.turnIndex}</strong>
        <span className="request-summary-meta">{clock(turn.auditAt ?? turn.receivedAt)}</span>
        <RequestModel model={turn.model} thinking={turn.thinking} />
        <span className="cost request-summary-meta" title="归档中的网关计费">
          {requestCostLabel(turn.charge, turn.chargeUsd)}
        </span>
        <RequestBadges request={turn} />
        {turn.retryOf ? (
          <span className="request-summary-meta">重试请求 {turn.retryOf}</span>
        ) : null}
      </summary>
      {open && (
        <div className="interaction-request-body">
          <TurnMetadata turn={turn} />
          <RequestEvidence
            id={id}
            interaction={interaction}
            turn={turn.turnIndex}
            view="input"
            search={search}
          />
          <RequestEvidence
            id={id}
            interaction={interaction}
            turn={turn.turnIndex}
            view="history"
            search={search}
          />
          <button
            type="button"
            className="link small"
            onClick={() => openRaw(turn.recordId, turn.requestId || `请求 ${turn.turnIndex}`)}
          >
            原始数据
          </button>
        </div>
      )}
    </details>
  );
}

export function InteractionRequests({
  id,
  interaction,
  search,
  openRaw,
}: {
  id: number;
  interaction: number;
  search: AppSearch;
  openRaw: (recordId: number, title: string) => void;
}) {
  const query = useInfiniteQuery(interactionRequestsQuery(id, interaction));
  if (query.isPending) return <Loading label="正在载入请求记录…" />;
  if (query.isError && !query.data)
    return <ErrorState error={query.error} retry={() => void query.refetch()} />;

  const turns = query.data?.pages.flatMap((page) => page.turns) ?? [];
  return (
    <>
      {turns.length > 0 ? (
        <ul className="interaction-request-list">
          {turns.map((turn) => (
            <li key={turn.turnIndex}>
              <RequestDetails
                id={id}
                interaction={interaction}
                turn={turn}
                search={search}
                openRaw={openRaw}
              />
            </li>
          ))}
        </ul>
      ) : (
        <p className="note">未找到请求记录。</p>
      )}
      {query.hasNextPage && (
        <button
          type="button"
          className="link small"
          disabled={query.isFetching}
          onClick={() => void query.fetchNextPage({ cancelRefetch: false })}
        >
          {query.isFetchingNextPage
            ? '正在载入请求记录…'
            : query.isFetchNextPageError
              ? '重试载入请求记录'
              : '继续载入请求记录'}
        </button>
      )}
    </>
  );
}
