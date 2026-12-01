import type { NormalizedMessage, NormalizedRequest } from './normalize/types';

export const readingPreviewLimit = 2048;
export type ReadingKind = 'prompt' | 'answer' | 'refusal';

export interface InteractionPreview {
  text: string;
  truncated: boolean;
  media?: { label: string };
  partial?: boolean;
  stage?: boolean;
}

export function interactionText(message: NormalizedMessage): string {
  return message.kind === 'media' ? '' : message.readerText.join('\n');
}

export function interactionPreview(message: NormalizedMessage): InteractionPreview {
  const text = interactionText(message);
  const truncated = text.length > readingPreviewLimit;
  const end =
    truncated && /[\uD800-\uDBFF]/.test(text[readingPreviewLimit - 1]!)
      ? readingPreviewLimit - 1
      : readingPreviewLimit;
  return {
    text: text.slice(0, end),
    truncated,
    ...(message.media && { media: message.media }),
  };
}

const deferredReasons = new Set([
  'tool_use',
  'tool_calls',
  'function_call',
  'pause_turn',
  'CONTINUATION',
]);

const incompleteReasons: Record<string, Set<string>> = {
  openai: new Set(['length', 'content_filter']),
  claude: new Set(['max_tokens', 'model_context_window_exceeded']),
  gemini: new Set([
    'MAX_TOKENS',
    'SAFETY',
    'RECITATION',
    'LANGUAGE',
    'OTHER',
    'BLOCKLIST',
    'PROHIBITED_CONTENT',
    'SPII',
    'MALFORMED_FUNCTION_CALL',
    'UNEXPECTED_TOOL_CALL',
    'IMAGE_SAFETY',
    'IMAGE_PROHIBITED_CONTENT',
    'IMAGE_OTHER',
    'NO_IMAGE',
    'IMAGE_RECITATION',
  ]),
  openai_responses: new Set(['max_output_tokens', 'content_filter']),
};

export function protocolAnswerStart(normalized: NormalizedRequest): number {
  const { output, protocol, stopReason, completeness } = normalized;
  if (deferredReasons.has(stopReason ?? '')) return output.length;
  if (!output.some((message) => message.kind === 'tool_call')) return 0;
  if (protocol !== 'claude' || stopReason !== 'end_turn' || completeness !== 'complete')
    return output.length;

  // Claude can finish server-side calls within the same assistant response.
  const pending = new Set<string>();
  let start = 0;
  for (const message of output) {
    const { kind, serverToolId } = message;
    if (kind === 'tool_call') {
      if (!serverToolId || pending.has(serverToolId)) return output.length;
      pending.add(serverToolId);
    } else if (kind === 'tool_result') {
      if (!serverToolId || !pending.delete(serverToolId)) return output.length;
      start = message.index + 1;
    }
  }
  return pending.size === 0 ? start : output.length;
}

export function replyReading(
  normalized: NormalizedRequest,
  message: NormalizedMessage,
  ordinaryAnswer: boolean,
): { kind: ReadingKind; explicit: boolean; partial: boolean; stage: boolean } | null {
  const { responsePhase: phase } = message;
  if (
    phase === 'commentary' ||
    phase === 'unknown' ||
    !message.readerText.some((text) => text.trim().length > 0)
  )
    return null;
  const refusal =
    message.kind === 'refusal' ||
    (message.kind === 'assistant' &&
      (message.refusal ||
        (normalized.protocol === 'claude' && normalized.stopReason === 'refusal')));
  const stage = phase === 'partial_answer';
  const explicit = phase === 'final_answer' || stage || refusal;
  if (!refusal && (message.kind !== 'assistant' || (!explicit && !ordinaryAnswer))) return null;
  const knownCompletedItem =
    normalized.protocol === 'openai_responses' &&
    message.completed &&
    (phase === 'final_answer' || stage || refusal);
  return {
    kind: refusal ? 'refusal' : 'answer',
    explicit,
    partial:
      !message.completed ||
      (!knownCompletedItem && normalized.completeness !== 'complete') ||
      incompleteReasons[normalized.protocol]?.has(normalized.stopReason ?? '') === true,
    stage,
  };
}
