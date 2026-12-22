import { object } from '../../contracts';
import {
  type AdapterResult,
  array,
  type CapturedEvent,
  contentMedia,
  contentProjection,
  contentValues,
  knownAssistantContent,
  message,
  roleKind,
  sourceText,
  sourceUserText,
  string,
} from './common';
import type { NormalizedMessage } from './types';

function chatMessage(value: unknown, completed = true): NormalizedMessage[] {
  const item = object(value);
  const role = string(item.role) || 'assistant';
  const calls = [...array(item.tool_calls)];
  const result: NormalizedMessage[] = [];
  // Chat conversions can send an empty string for a tool-only reply. History
  // and streamed completions often omit that content or use null.
  const emptyCustomReply =
    item.content === '' && calls.some((call) => object(call).type === 'custom');
  if (
    (item.content !== null && item.content !== undefined && !emptyCustomReply) ||
    (calls.length === 0 && !item.function_call)
  ) {
    result.push(
      message(
        roleKind(role),
        {
          type: 'message',
          role,
          name: item.name,
          call_id: item.tool_call_id,
          content: contentProjection(item.content),
        },
        contentValues(item.content),
        {
          role,
          name: item.name,
          callId: item.tool_call_id,
          media: contentMedia(item.content),
          userText: role === 'user' ? sourceUserText(item.content) : '',
        },
        completed,
      ),
    );
  }
  for (const normalized of result) {
    normalized.readerText = sourceText(item.content, role === 'assistant');
    if (role === 'assistant')
      normalized.refusal = array(item.content).some(
        (part) => object(part).type === 'refusal' && string(object(part).refusal).trim().length > 0,
      );
    normalized.evidence &&= knownAssistantContent(item.content);
    normalized.prefixKnown =
      item.content === null ||
      item.content === undefined ||
      typeof item.content === 'string' ||
      (Array.isArray(item.content) &&
        item.content.every((value) =>
          [
            'text',
            'input_text',
            'output_text',
            'refusal',
            'image_url',
            'input_image',
            'input_audio',
            'input_file',
          ].includes(string(object(value).type)),
        ));
  }
  if (role === 'assistant' && typeof item.refusal === 'string' && item.refusal.length)
    result.push(
      message(
        'refusal',
        { type: 'refusal', role, refusal: item.refusal },
        [item.refusal],
        { role },
        completed,
      ),
    );
  if (item.function_call) calls.push({ type: 'function', function: item.function_call });
  for (const value of calls) {
    const call = object(value);
    const custom = call.type === 'custom';
    const tool = object(custom ? call.custom : call.function);
    const input = custom ? tool.input : tool.arguments;
    if (custom && (typeof tool.name !== 'string' || !tool.name || typeof input !== 'string')) {
      result.push(message('other', { role, call }, [call], { role }, completed));
      continue;
    }
    result.push(
      message(
        'tool_call',
        {
          type: call.type ?? 'function',
          role,
          call_id: call.id,
          name: tool.name,
          arguments: input,
        },
        [input ?? ''],
        { role, name: tool.name, callId: call.id },
        completed,
      ),
    );
  }
  return result;
}
interface Choice {
  role: string;
  content: string;
  refusal: string;
  finished: boolean;
  reason?: string;
  calls: Map<
    number,
    {
      id: string;
      type: string;
      function: { name: string; arguments: string };
      custom?: { name: string; input: string };
    }
  >;
}
export function chat(
  body: Record<string, unknown>,
  final: Record<string, unknown>,
  events: CapturedEvent[],
): AdapterResult {
  const input = array(body.messages).flatMap((item, i) => {
    const messages = chatMessage(item);
    for (const m of messages) if (m.media) m.mediaPointer = `/messages/${i}/content`;
    return messages;
  });
  const finalChoices = array(final.choices);
  const first = finalChoices.map(object).find((choice, index) => (choice.index ?? index) === 0);
  if (first?.message) {
    const output = chatMessage(first.message);
    if (output[0]) output[0].alternatives = Math.max(0, finalChoices.length - 1);
    return {
      input,
      output,
      terminal: true,
      responseId: string(final.id),
      stopReason: string(first.finish_reason),
    };
  }
  const choices = new Map<number, Choice>();
  let responseId = '';
  for (const { data } of events) {
    responseId ||= string(data.id);
    for (const value of array(data.choices)) {
      const item = object(value);
      const index = typeof item.index === 'number' ? item.index : 0;
      let state = choices.get(index);
      if (!state) {
        state = { role: 'assistant', content: '', refusal: '', finished: false, calls: new Map() };
        choices.set(index, state);
      }
      const delta = object(item.delta);
      state.role = string(delta.role) || state.role;
      state.content += string(delta.content);
      state.refusal += string(delta.refusal);
      const calls = [...array(delta.tool_calls)];
      if (delta.function_call) calls.push({ index: 0, function: delta.function_call });
      for (const value of calls) {
        const call = object(value);
        const fn = object(call.function);
        const callIndex = typeof call.index === 'number' ? call.index : 0;
        let tool = state.calls.get(callIndex);
        if (!tool) {
          tool = { id: '', type: 'function', function: { name: '', arguments: '' } };
          state.calls.set(callIndex, tool);
        }
        tool.id ||= string(call.id);
        tool.type = string(call.type) || (call.custom ? 'custom' : tool.type);
        if (call.custom) {
          const custom = object(call.custom);
          tool.custom ??= { name: '', input: '' };
          tool.custom.name += string(custom.name);
          tool.custom.input += string(custom.input);
        }
        tool.function.name += string(fn.name);
        tool.function.arguments += string(fn.arguments);
      }
      if (typeof item.finish_reason === 'string' && item.finish_reason.length) {
        state.finished = true;
        state.reason = string(item.finish_reason);
      }
    }
  }
  const primary = choices.get(0);
  const output = primary
    ? chatMessage(
        {
          role: primary.role,
          content: primary.content || (primary.calls.size ? null : ''),
          refusal: primary.refusal,
          tool_calls: [...primary.calls].sort(([a], [b]) => a - b).map(([, call]) => call),
        },
        primary.finished,
      )
    : [];
  if (output[0]) output[0].alternatives = Math.max(0, choices.size - 1);
  return {
    input,
    output,
    terminal: primary?.finished === true || events.some(({ data }) => data.unparsed === '[DONE]'),
    invalid: primary?.finished !== true,
    responseId,
    stopReason: primary?.reason,
  };
}
