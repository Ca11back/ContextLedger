import { type Envelope, object } from '../contracts';
import { MAX_ACTIVITY_TIMESTAMP } from '../conversation-contracts';
import { hash } from './codec';

export interface IsolationDomain {
  source: string;
  userId: string;
  tokenId: string;
  protocol: string;
}
export type RequestKind = 'turn' | 'prewarm' | 'compaction' | 'memory';
export interface DeclaredIdentity {
  clientKind: string;
  threadKey: string;
  turnKey: string | null;
  sessionKey: string | null;
  parentThreadKey: string | null;
  forkedThreadKey: string | null;
  requestKind: RequestKind | null;
  windowKey: string | null;
  agentName: string | null;
  subagentKind: string | null;
}
export function identityId(value: unknown): string | null {
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return typeof value === 'string' && value.trim().length > 0 ? value : null;
}
export function reportStartTime(value: unknown): number | null {
  return typeof value === 'number' &&
    Number.isSafeInteger(value) &&
    value > 0 &&
    value <= MAX_ACTIVITY_TIMESTAMP
    ? value
    : null;
}
export function isolationDomain(envelope: Envelope, protocol: string): IsolationDomain | null {
  const userId = identityId(object(envelope.report.user).id);
  const tokenId = identityId(object(envelope.report.token).id);
  return userId === null || tokenId === null
    ? null
    : { source: envelope.source, userId, tokenId, protocol };
}
export function identityKey(
  domain: IsolationDomain,
  namespace: 'thread' | 'session' | 'window' | 'turn',
  value: string,
): string {
  return hash(
    JSON.stringify([
      'cl-id-v1',
      domain.source,
      domain.userId,
      domain.tokenId,
      domain.protocol,
      namespace,
      value,
    ]),
  );
}
