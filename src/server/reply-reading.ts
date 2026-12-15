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

export function protocolAnswerStart(normalized: NormalizedRequest): number {
  return normalized.answer.start;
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
    (message.kind === 'assistant' && (message.refusal || normalized.answer.refusal));
  const stage = phase === 'partial_answer';
  const explicit = phase === 'final_answer' || stage || refusal;
  if (!refusal && (message.kind !== 'assistant' || (!explicit && !ordinaryAnswer))) return null;
  const knownCompletedItem =
    normalized.answer.itemCompletion &&
    message.completed &&
    (phase === 'final_answer' || stage || refusal);
  return {
    kind: refusal ? 'refusal' : 'answer',
    explicit,
    partial:
      !message.completed ||
      (!knownCompletedItem && normalized.completeness !== 'complete') ||
      normalized.answer.incomplete,
    stage,
  };
}
