import type { NormalizedRequest } from './types';

type AnswerEvidence = Pick<
  NormalizedRequest,
  'output' | 'protocol' | 'stopReason' | 'completeness'
>;

/** Translate protocol stop signals once, before any reader or index consumes them. */
export function answerEvidence(input: AnswerEvidence) {
  const { protocol, stopReason } = input;
  return {
    start: answerStart(input),
    refusal: protocol === 'claude' && stopReason === 'refusal',
    incomplete: incompleteReasons[protocol]?.has(stopReason ?? '') === true,
    itemCompletion: protocol === 'openai_responses',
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

function answerStart({ output, protocol, stopReason, completeness }: AnswerEvidence): number {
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
