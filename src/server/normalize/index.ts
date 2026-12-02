import { type Envelope, object } from '../../contracts';
import { hash } from '../codec';
import { identityId, isolationDomain, parseCodexIdentity, reportStartTime } from '../identity';
import { alphaSearch } from './alpha-search';
import { chat } from './chat';
import { claude } from './claude';
import { type AdapterResult, capturedEvents, chainHashes, string } from './common';
import { gemini } from './gemini';
import { responses } from './responses';
import type { NormalizedMessage, NormalizedRequest } from './types';

export { canonicalJson, chainHashes } from './common';
export type {
  AnnouncedOutputItem,
  CodexContextPart,
  Completeness,
  MessageKind,
  NormalizedMessage,
  NormalizedPart,
  NormalizedRequest,
} from './types';

const chatProtocols = new Set(['openai', 'openai_responses', 'claude', 'gemini']);
function hasContent(messages: NormalizedMessage[]): boolean {
  return messages.some(
    (m) =>
      (m.kind === 'assistant' || m.kind === 'tool_call') &&
      m.evidence &&
      m.parts.some((p) => p.text.length > 0),
  );
}
function completedPrefix(output: NormalizedMessage[]): NormalizedMessage[] {
  const prefix: NormalizedMessage[] = [];
  for (const [i, m] of output.entries()) {
    if (
      !m.completed ||
      m.kind === 'other' ||
      m.prefixKnown === false ||
      (m.outputIndex !== undefined && m.outputIndex !== i)
    )
      break;
    prefix.push(m);
  }
  return prefix;
}
export function trailingToolResultsStart(input: readonly NormalizedMessage[]): number | null {
  // A trailing tool result follows the assistant tool call; keep all parallel results together.
  let i = input.length - 1;
  while (i >= 0 && input[i]!.kind === 'tool_result') i--;
  return i < input.length - 1 && i >= 0 && input[i]!.kind === 'tool_call' ? i + 1 : null;
}
export function leadingHistoryCount(input: NormalizedMessage[]): number {
  const toolResults = trailingToolResultsStart(input);
  if (toolResults !== null) return toolResults;
  for (let i = input.length - 1; i >= 0; i--) if (input[i]!.kind === 'user') return i;
  return 0;
}
export function normalizeEnvelope(envelope: Envelope): NormalizedRequest {
  const format = string(envelope.context.format);
  const report = envelope.report;
  const body = object(object(report.request).body);
  // The gateway exposes /responses/compact as a separate format. Only an
  // explicitly identified Codex compact shares the Responses identity domain.
  const responsesFormat = format === 'openai_responses' || format === 'openai_responses_compaction';
  const responsesDomain = responsesFormat ? isolationDomain(envelope, 'openai_responses') : null;
  const declared = parseCodexIdentity(body, responsesDomain);
  const identity = format === 'openai_responses_compaction' && !declared?.turnKey ? null : declared;
  const codexCompaction = Boolean(
    identity && (format === 'openai_responses_compaction' || identity.requestKind === 'compaction'),
  );
  const protocol = codexCompaction ? 'openai_responses' : format;
  const response = object(report.response);
  const final = object(response.body);
  const events = capturedEvents(response.events);
  let adapted: AdapterResult = { input: [], output: [], terminal: false };
  switch (protocol) {
    case 'openai':
      adapted = chat(body, final, events);
      break;
    case 'openai_responses':
      adapted = responses(body, final, events, codexCompaction, identity?.clientKind === 'codex');
      break;
    case 'claude':
      adapted = claude(body, final, events);
      break;
    case 'gemini':
      adapted = gemini(body, final, events);
      break;
    case 'openai_alpha_search':
      adapted = alphaSearch(response);
      break;
  }
  const failed =
    Number(response.status) >= 400 ||
    Boolean(report.error) ||
    Boolean(final.error) ||
    (protocol === 'openai_responses' && final.status === 'failed') ||
    events.some(
      ({ type, data }) =>
        type === 'error' ||
        type === 'response.failed' ||
        type === 'response.error' ||
        Boolean(data.error),
    );
  const completeness = failed
    ? 'error'
    : response.truncated === true || !adapted.terminal || adapted.invalid || adapted.incomplete
      ? 'partial'
      : 'complete';
  const input = adapted.input.map((m, index) => ({ ...m, side: 'input' as const, index }));
  const output = adapted.output.map((m, index) => ({
    ...m,
    side: 'output' as const,
    index,
    userText: '',
  }));
  const evidence =
    completeness === 'error' ? [] : completeness === 'complete' ? output : completedPrefix(output);
  const domain =
    responsesFormat && protocol === 'openai_responses'
      ? responsesDomain
      : isolationDomain(envelope, protocol);
  const previousResponseId =
    protocol === 'openai_responses' &&
    typeof body.previous_response_id === 'string' &&
    body.previous_response_id.trim()
      ? body.previous_response_id
      : null;
  const inputPrefixes = chainHashes(input);
  const inputEligible = input.some(
    (m) =>
      !['system', 'context', 'reasoning', 'other'].includes(m.kind) ||
      (m.kind === 'context' && m.role === 'user' && m.codexContext !== undefined),
  );
  const inputChain = previousResponseId ? null : (inputPrefixes.at(-1) ?? null);
  const retryInputChain = inputPrefixes.at(-1) ?? hash('cl-chain-v1');
  const evidenceChain =
    !codexCompaction &&
    !previousResponseId &&
    completeness !== 'error' &&
    inputEligible &&
    hasContent(evidence)
      ? (chainHashes(evidence, inputPrefixes.at(-1) ?? 'cl-chain-v1').at(-1) ?? null)
      : null;
  const leading = leadingHistoryCount(input);
  const lastUserText = input.reduce((latest, m) => m.userText || latest, '');
  const titleText =
    input.slice(leading).find((m) => m.userText.length > 0)?.userText ?? lastUserText;
  const announcementsValid =
    completeness === 'partial' &&
    identity !== null &&
    !previousResponseId &&
    adapted.announcementsValid === true;
  return {
    protocol,
    chat: chatProtocols.has(protocol),
    domain,
    userId: identityId(object(report.user).id),
    tokenId: identityId(object(report.token).id),
    identity,
    ...(codexCompaction && { codexCompaction }),
    startedAt: reportStartTime(report.startedAt),
    completeness,
    announcedOutput: announcementsValid ? (adapted.announcedOutput ?? []) : [],
    announcementsValid,
    input,
    output,
    evidence,
    inputCount: input.length,
    evidenceCount: input.length + evidence.length,
    inputChain,
    retryInputChain,
    evidenceChain,
    inputPrefixes,
    inputEligible,
    responseId: adapted.responseId || null,
    previousResponseId,
    title: titleText,
    lastUserText,
    leadingHistoryCount: leading,
    media: [...input, ...output].some((m) => Boolean(m.media)),
    stopReason: adapted.stopReason || null,
  };
}
