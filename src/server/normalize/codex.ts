import { type Envelope, object } from '../../contracts';
import { isCodexPrewarm } from '../codex-prewarm';
import {
  type DeclaredIdentity,
  type IsolationDomain,
  identityKey,
  isolationDomain,
  type RequestKind,
} from '../identity';
import { codexContextParts, isCodexTurnAborted } from './codex-context';
import { array, type InputEnhancer, sourceText, sourceUserText } from './common';

function identityValue(value: unknown, limit = 256): string | null {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= limit
    ? value
    : null;
}
export function parseCodexIdentity(
  body: unknown,
  domain: IsolationDomain | null,
): DeclaredIdentity | null {
  if (!domain) return null;
  const metadata = object(object(body).client_metadata);
  const encoded = metadata['x-codex-turn-metadata'];
  if (typeof encoded !== 'string') return null;
  let declaration: Record<string, unknown>;
  try {
    declaration = object(JSON.parse(encoded));
  } catch {
    return null;
  }
  const thread = identityValue(declaration.thread_id);
  if (thread === null) return null;
  const turn = identityValue(declaration.turn_id);
  const kind = declaration.request_kind;
  const key = (namespace: 'thread' | 'session' | 'window', value: unknown) => {
    const valid = identityValue(value);
    return valid === null ? null : identityKey(domain, namespace, valid);
  };
  return {
    clientKind: 'codex',
    threadKey: identityKey(domain, 'thread', thread),
    turnKey: turn === null ? null : identityKey(domain, 'turn', JSON.stringify([thread, turn])),
    sessionKey: key('session', declaration.session_id),
    parentThreadKey: key('thread', declaration.parent_thread_id),
    forkedThreadKey: key('thread', declaration.forked_from_thread_id),
    requestKind:
      kind === 'turn' || kind === 'prewarm' || kind === 'compaction' || kind === 'memory'
        ? kind
        : null,
    windowKey: key('window', identityValue(declaration.window_id) ?? metadata['x-codex-window-id']),
    agentName: identityValue(declaration.agent_name, 64),
    subagentKind: identityValue(declaration.subagent_kind, 32),
  };
}

const enrichInput: InputEnhancer = (item, message) => {
  const context = codexContextParts(item);
  if (isCodexTurnAborted(item)) message.interrupted = true;
  if (context.length) {
    message.inputContext = context.map((part) => ({
      ...part,
      attachToPrompt: ['environment_context', 'client_time', 'agents_md'].includes(part.kind),
    }));
    const content = array(object(item).content);
    if (context.length === content.length) {
      message.kind = 'context';
      message.name = context[0]!.kind;
      message.readerText = [];
      message.userText = '';
    } else {
      const suppliedContext = new Set(context.map(({ partIndex }) => partIndex));
      const remaining = content.filter((_, index) => !suppliedContext.has(index));
      message.readerText = sourceText(remaining);
      message.userText = message.kind === 'user' ? sourceUserText(remaining) : '';
    }
  }
};

/** A format is not a client identity. Never infer a client from a model or prompt text. */
export function codexProfile(envelope: Envelope, format: string, body: Record<string, unknown>) {
  const compact = format === 'openai_responses_compaction';
  if (!compact && format !== 'openai_responses') return null;
  const declared = parseCodexIdentity(body, isolationDomain(envelope, 'openai_responses'));
  const identity = compact && !declared?.turnKey ? null : declared;
  const requestKind: RequestKind = isCodexPrewarm(envelope, format)
    ? 'prewarm'
    : identity && (compact || identity.requestKind === 'compaction')
      ? 'compaction'
      : identity?.requestKind === 'memory'
        ? 'memory'
        : 'turn';
  return {
    identity,
    requestKind,
    protocol: requestKind === 'compaction' ? 'openai_responses' : format,
    enrich: identity ? enrichInput : undefined,
  };
}
