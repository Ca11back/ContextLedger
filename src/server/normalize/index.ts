import { type Envelope, object } from '../../contracts';
import { hash } from '../codec';
import { identityId, isolationDomain, reportStartTime } from '../identity';
import { alphaSearch } from './alpha-search';
import { chat } from './chat';
import { claude } from './claude';
import { codexProfile } from './codex';
import { type AdapterResult, capturedEvents, chainHashes, string } from './common';
import { gemini } from './gemini';
import { answerEvidence } from './outcome';
import { bodyProtocol, chatFormats } from './protocol';
import { responses } from './responses';
import type { NormalizedMessage, NormalizedRequest } from './types';

export { canonicalJson, chainHashes } from './common';
export type {
  AnnouncedOutputItem,
  Completeness,
  InputContextPart,
  MessageKind,
  NormalizedMessage,
  NormalizedPart,
  NormalizedRequest,
} from './types';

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
  const report = envelope.report;
  const response = object(report.response);
  const events = capturedEvents(response.events);
  const format = bodyProtocol(envelope, events);
  const body = object(object(report.request).body);
  const client = codexProfile(envelope, format, body);
  const protocol = client?.protocol ?? format;
  const identity = client?.identity ?? null;
  const requestKind = client?.requestKind ?? 'turn';
  const final = object(response.body);
  let adapted: AdapterResult = { input: [], output: [], terminal: false };
  switch (protocol) {
    case 'openai':
      adapted = chat(body, final, events);
      break;
    case 'openai_responses':
      adapted = responses(body, final, events, requestKind === 'compaction', client?.enrich);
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
  const domain = isolationDomain(envelope, protocol);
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
      (m.kind === 'context' && m.role === 'user' && m.inputContext !== undefined),
  );
  const inputChain = previousResponseId ? null : (inputPrefixes.at(-1) ?? null);
  const retryInputChain = inputPrefixes.at(-1) ?? hash('cl-chain-v1');
  const evidenceChain =
    requestKind !== 'compaction' &&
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
    gatewayFormat: string(envelope.context.format),
    protocol,
    chat: chatFormats.has(protocol),
    answer: answerEvidence({
      protocol,
      output,
      completeness,
      stopReason: adapted.stopReason || null,
    }),
    domain,
    userId: identityId(object(report.user).id),
    tokenId: identityId(object(report.token).id),
    identity,
    requestKind,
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
