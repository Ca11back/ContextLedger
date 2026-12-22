import { object } from '../../contracts';
import {
  type AdapterResult,
  array,
  boundedUserText,
  type CapturedEvent,
  mediaDisplay,
  message,
  roleKind,
  string,
} from './common';
import type { NormalizedMessage } from './types';

function finishReason(value: unknown): string {
  return value === 'FINISH_REASON_UNSPECIFIED' ? '' : string(value);
}

/** Join adjacent textual deltas only; a thought/answer/call boundary is semantic. */
function appendPart(parts: Record<string, unknown>[], value: unknown): void {
  const part = object(value);
  const last = parts.at(-1);
  if (
    typeof part.text === 'string' &&
    last &&
    typeof last.text === 'string' &&
    Boolean(last.thought) === Boolean(part.thought) &&
    (last.thoughtSignature === undefined ||
      part.thoughtSignature === undefined ||
      last.thoughtSignature === part.thoughtSignature) &&
    Object.keys(part).every((key) => ['text', 'thought', 'thoughtSignature'].includes(key)) &&
    Object.keys(last).every((key) => ['text', 'thought', 'thoughtSignature'].includes(key))
  ) {
    last.text += part.text;
    if (part.thoughtSignature !== undefined) last.thoughtSignature = part.thoughtSignature;
  } else parts.push({ ...part });
}
function normalizeParts(
  values: unknown,
  role: string,
  completed = true,
  pointer?: string,
): NormalizedMessage[] {
  const parts: Record<string, unknown>[] = [];
  const positions: number[] = [];
  for (const [index, value] of array(values).entries()) {
    appendPart(parts, value);
    if (parts.length > positions.length) positions.push(index);
  }
  const userText =
    role === 'user'
      ? boundedUserText(
          parts.flatMap((p) =>
            typeof p.text === 'string' &&
            p.thought !== true &&
            Object.keys(p).every((key) => ['text', 'thought', 'thoughtSignature'].includes(key))
              ? [p.text]
              : [],
          ),
        )
      : '';
  return parts.map((p, i) => {
    const fields = { role };
    if (typeof p.text === 'string') {
      const known = Object.keys(p).every((key) =>
        ['text', 'thought', 'thoughtSignature'].includes(key),
      );
      return message(
        known ? (p.thought === true ? 'reasoning' : roleKind(role)) : 'other',
        { role, part: p },
        known ? [p.text] : [p],
        { ...fields, userText },
        completed,
      );
    }
    if (p.functionCall) {
      const call = object(p.functionCall);
      return message(
        'tool_call',
        { role, part: p },
        [call.args ?? ''],
        { role, name: call.name, callId: call.id },
        completed,
      );
    }
    if (p.functionResponse) {
      const call = object(p.functionResponse);
      return message(
        'tool_result',
        { role, part: p },
        [call.response ?? ''],
        { role, name: call.name, callId: call.id },
        completed,
      );
    }
    if (p.inlineData || p.fileData) {
      const media = message(
        'media',
        { role, part: p },
        mediaDisplay(p, 'gemini')!.values,
        { role, media: mediaDisplay(p, 'gemini')!.label },
        completed,
      );
      if (pointer) media.mediaPointer = `${pointer}/${positions[i]}`;
      if (userText) media.mediaCaption = userText;
      return media;
    }
    return message('other', { role, part: p }, [p], fields, completed);
  });
}
export function gemini(
  body: Record<string, unknown>,
  final: Record<string, unknown>,
  events: CapturedEvent[],
): AdapterResult {
  const input = normalizeParts(
    object(body.systemInstruction ?? body.system_instruction).parts,
    'system',
  );
  for (const [i, value] of array(body.contents).entries()) {
    const content = object(value);
    input.push(
      ...normalizeParts(
        content.parts,
        content.role === 'model' ? 'assistant' : string(content.role) || 'user',
        true,
        `/contents/${i}/parts`,
      ),
    );
  }
  if (Array.isArray(final.candidates)) {
    const candidate =
      final.candidates.map(object).find((value, index) => (value.index ?? index) === 0) ?? {};
    const reason =
      finishReason(candidate.finishReason) || string(object(final.promptFeedback).blockReason);
    const output = normalizeParts(object(candidate.content).parts, 'assistant');
    if (output[0]) output[0].alternatives = Math.max(0, final.candidates.length - 1);
    return {
      input,
      output,
      terminal: Boolean(reason),
      responseId: string(final.responseId),
      stopReason: reason,
    };
  }
  const candidates = new Map<number, { parts: Record<string, unknown>[]; reason: string }>();
  let responseId = '';
  let blocked = string(object(final.promptFeedback).blockReason);
  for (const { data } of events) {
    responseId ||= string(data.responseId);
    blocked ||= string(object(data.promptFeedback).blockReason);
    for (const value of array(data.candidates)) {
      const candidate = object(value);
      const index = typeof candidate.index === 'number' ? candidate.index : 0;
      let state = candidates.get(index);
      if (!state) {
        state = { parts: [], reason: '' };
        candidates.set(index, state);
      }
      for (const part of array(object(candidate.content).parts)) appendPart(state.parts, part);
      state.reason = finishReason(candidate.finishReason) || state.reason;
    }
  }
  const primary = candidates.get(0);
  const output = primary ? normalizeParts(primary.parts, 'assistant', Boolean(primary.reason)) : [];
  if (output[0]) output[0].alternatives = Math.max(0, candidates.size - 1);
  return {
    input,
    output,
    terminal: Boolean(primary?.reason || blocked),
    responseId,
    stopReason: primary?.reason || blocked,
  };
}
