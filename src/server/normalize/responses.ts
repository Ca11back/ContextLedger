import { object } from '../../contracts';
import { hash } from '../codec';
import { codexContextParts, isCodexTurnAborted } from './codex-context';
import {
  type AdapterResult,
  array,
  type CapturedEvent,
  contentMedia,
  contentProjection,
  contentValues,
  knownAssistantContent,
  mediaDisplay,
  message,
  roleKind,
  sourceText,
  sourceUserText,
  string,
} from './common';
import {
  observedResponsesOutput,
  type ResponseOutputSnapshot,
  responsesTextPart,
} from './responses-output';
import type { AnnouncedOutputItem, NormalizedMessage } from './types';

const controls = new Set(['compaction', 'context', 'additional_tools', 'configuration_update']);
const knownTypes = new Set([
  'message',
  'function_call',
  'custom_tool_call',
  'function_call_output',
  'custom_tool_call_output',
  'reasoning',
]);
function shellId(item: Record<string, unknown>): string | undefined {
  return typeof item.id === 'string' && item.id.trim().length > 0 && item.id.length <= 512
    ? hash(item.id)
    : undefined;
}
export function responseItem(value: unknown, completed = true): NormalizedMessage {
  const item = object(value);
  const normalized = normalizeResponseItem(value, completed);
  const type = string(item.type) || (item.role ? 'message' : 'unknown');
  if (knownTypes.has(type)) {
    normalized.wireItemType = type;
    normalized.itemIdHash = shellId(item);
  }
  if (type === 'message' && item.role === 'assistant' && Array.isArray(item.content)) {
    const textParts = item.content.map((part) => responsesTextPart(part, completed));
    if (textParts.every((part) => part !== null)) normalized.responsesTextParts = textParts;
    normalized.responsesCompletedStatus = item.status === 'completed';
  }
  return normalized;
}
function normalizeResponseItem(value: unknown, completed = true): NormalizedMessage {
  const item = object(value);
  const type = string(item.type) || (item.role ? 'message' : 'unknown');
  const role = string(item.role) || (type === 'message' ? 'user' : '');
  const fields = { role, name: item.name, callId: item.call_id };
  if (type === 'message') {
    const normalized = message(
      roleKind(role),
      {
        type,
        role,
        name: item.name,
        call_id: item.call_id,
        content: contentProjection(item.content),
      },
      contentValues(item.content),
      {
        ...fields,
        media: contentMedia(item.content),
        userText: role === 'user' ? sourceUserText(item.content) : '',
      },
      completed,
    );
    normalized.readerText = sourceText(item.content, role === 'assistant');
    if (role === 'assistant') {
      if (item.phase !== undefined && item.phase !== null)
        normalized.responsePhase =
          item.phase === 'commentary' ||
          item.phase === 'partial_answer' ||
          item.phase === 'final_answer'
            ? item.phase
            : 'unknown';
      normalized.refusal = array(item.content).some(
        (part) => object(part).type === 'refusal' && string(object(part).refusal).trim().length > 0,
      );
    }
    normalized.evidence &&= knownAssistantContent(item.content);
    normalized.prefixKnown =
      typeof item.content === 'string' ||
      (Array.isArray(item.content) &&
        item.content.every((value) => {
          const type = string(object(value).type);
          return [
            'input_text',
            'output_text',
            'text',
            'refusal',
            'input_image',
            'image_url',
            'input_audio',
            'input_file',
          ].includes(type);
        }));
    return normalized;
  }
  if (type === 'function_call' || type === 'custom_tool_call') {
    const key = type === 'function_call' ? 'arguments' : 'input';
    return message(
      'tool_call',
      { type, name: item.name, call_id: item.call_id, [key]: item[key] },
      [item[key] ?? ''],
      fields,
      completed,
    );
  }
  if (type === 'function_call_output' || type === 'custom_tool_call_output')
    return message(
      'tool_result',
      { type, call_id: item.call_id, output: item.output },
      [item.output ?? ''],
      fields,
      completed,
    );
  if (type === 'reasoning') {
    const normalized = message(
      'reasoning',
      { type, summary: contentProjection(item.summary) },
      contentValues(item.summary),
      fields,
      completed,
    );
    normalized.prefixKnown =
      item.summary === undefined ||
      (Array.isArray(item.summary) &&
        item.summary.every((value) =>
          ['summary_text', 'text'].includes(string(object(value).type)),
        ));
    return normalized;
  }
  if (controls.has(type)) return message('context', item, [], fields, completed);
  if (type === 'input_image' || type === 'input_audio' || type === 'input_file')
    return message(
      'media',
      item,
      mediaDisplay(item)!.values,
      { ...fields, media: mediaDisplay(item)!.label },
      completed,
    );
  return message('other', value, [value], fields, completed);
}
function inputItems(body: Record<string, unknown>, codex: boolean): NormalizedMessage[] {
  const result: NormalizedMessage[] = [];
  if (body.instructions !== undefined && body.instructions !== null && body.instructions !== '') {
    result.push(
      message('system', { type: 'instructions', content: body.instructions }, [body.instructions], {
        role: 'system',
      }),
    );
  }
  const items =
    typeof body.input === 'string' ? [{ role: 'user', content: body.input }] : array(body.input);
  for (const item of items) {
    const message = responseItem(item);
    const context = codex ? codexContextParts(item) : [];
    if (codex && isCodexTurnAborted(item)) message.codexTurnAborted = true;
    if (context.length) {
      message.codexContext = context;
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
    result.push(message);
  }
  return result;
}
export function responses(
  body: Record<string, unknown>,
  final: Record<string, unknown>,
  events: CapturedEvent[],
  compaction = false,
  codex = false,
): AdapterResult {
  let selected = final;
  const compacted = compaction && final.object === 'response.compaction';
  let completed = Array.isArray(final.output) && (final.status === 'completed' || compacted);
  const snapshots: ResponseOutputSnapshot[] = Array.isArray(final.output)
    ? [{ output: final.output, complete: completed, rank: 55 }]
    : [];
  let terminal =
    final.status === 'completed' ||
    final.status === 'incomplete' ||
    final.status === 'failed' ||
    compacted;
  let incomplete = final.status === 'incomplete';
  const announced: AnnouncedOutputItem[] = [];
  const announcedIds = new Set<string>();
  const completedIndexes = new Set<number>();
  let announcementsValid = true;
  let sawAnnouncement = false;
  let recoveryValid = true;
  for (const event of events) {
    const snapshot = object(event.data.response);
    const eventComplete =
      event.type === 'response.completed' &&
      (snapshot.status === undefined || snapshot.status === 'completed');
    if (
      [
        'response.created',
        'response.in_progress',
        'response.completed',
        'response.incomplete',
        'response.failed',
      ].includes(event.type) &&
      Array.isArray(snapshot.output)
    )
      snapshots.push({
        output: snapshot.output,
        complete: eventComplete,
        rank: eventComplete ? 60 : event.type === 'response.in_progress' ? 20 : 30,
      });
    if (['response.completed', 'response.incomplete', 'response.failed'].includes(event.type)) {
      terminal = true;
      if (event.type === 'response.incomplete') incomplete = true;
      if (Object.keys(snapshot).length) selected = snapshot;
      if (Array.isArray(snapshot.output) && event.type === 'response.completed')
        completed ||= eventComplete;
    }
    if (event.type === 'response.output_item.added') {
      sawAnnouncement = true;
      const item = object(event.data.item);
      const type = string(item.type);
      const idHash = shellId(item);
      const index = event.data.output_index;
      if (
        !Number.isSafeInteger(index) ||
        index !== announced.length ||
        !idHash ||
        !knownTypes.has(type) ||
        announcedIds.has(idHash) ||
        announced.length >= 256
      ) {
        announcementsValid = false;
      } else if (announcementsValid) {
        announced.push({ index: index as number, type, idHash });
        announcedIds.add(idHash);
      }
    }
    if (event.type === 'response.output_item.done' && event.data.item === undefined) {
      recoveryValid = false;
      announcementsValid = false;
    }
    if (event.type === 'response.output_item.done' && event.data.item !== undefined) {
      const sourceIndex = event.data.output_index;
      const validIndex =
        typeof sourceIndex === 'number' && Number.isSafeInteger(sourceIndex) && sourceIndex >= 0;
      const index = validIndex ? sourceIndex : -1;
      const item = object(event.data.item);
      const normalized = responseItem(
        item,
        item.status !== 'in_progress' && item.status !== 'incomplete',
      );
      if (!validIndex || completedIndexes.has(index)) {
        recoveryValid = false;
        announcementsValid = false;
      }
      completedIndexes.add(index);
      const announcedItem = announced[index];
      if (
        !validIndex ||
        !announcedItem ||
        announcedItem.idHash !== shellId(item) ||
        announcedItem.type !== item.type
      )
        announcementsValid = false;
      else if (
        normalized.completed &&
        normalized.kind !== 'other' &&
        normalized.prefixKnown !== false
      )
        announcedItem.completedHash = normalized.itemHash;
      else announcementsValid = false;
    }
  }

  const observed = observedResponsesOutput(snapshots, events);
  const conflictedOutput = observed.some((item) => item.conflicted);
  const output = observed.map(({ item, index, complete, textParts, ambiguous, conflicted }) => {
    const normalized = responseItem(item, complete);
    normalized.outputIndex = index;
    normalized.responsesTextParts = textParts;
    if (ambiguous || conflicted) normalized.prefixKnown = false;
    return normalized;
  });
  // A partial body can retain completed items even when no done event was captured.
  // Bind those known results as well; their announcement must not degrade to id-only proof.
  if (announcementsValid && sawAnnouncement)
    for (const [index, value] of array(selected.output).entries()) {
      const item = responseItem(
        value,
        object(value).status !== 'in_progress' && object(value).status !== 'incomplete',
      );
      const announcement = announced[index];
      if (
        !announcement ||
        item.itemIdHash !== announcement.idHash ||
        item.wireItemType !== announcement.type
      ) {
        announcementsValid = false;
        break;
      } else if (item.completed) {
        if (
          item.kind === 'other' ||
          item.prefixKnown === false ||
          (announcement.completedHash !== undefined && announcement.completedHash !== item.itemHash)
        ) {
          announcementsValid = false;
          break;
        } else announcement.completedHash = item.itemHash;
      }
    }
  if (!recoveryValid && !completed && output[0]) output[0].prefixKnown = false;
  const validAnnouncements =
    announcementsValid &&
    !conflictedOutput &&
    sawAnnouncement &&
    announced.length > 0 &&
    Buffer.byteLength(JSON.stringify(announced)) <= 65_536;
  return {
    input: inputItems(body, codex),
    output,
    terminal,
    incomplete,
    // Invalid recovery positions remain readable but cannot establish a prefix.
    ...((!completed && (!recoveryValid || (terminal && !incomplete))) ||
    conflictedOutput ||
    output.some((item) => !item.completed)
      ? { invalid: true }
      : {}),
    announcedOutput: validAnnouncements ? announced : [],
    announcementsValid: validAnnouncements,
    responseId:
      string(selected.id) ||
      string(final.id) ||
      events.map((e) => string(object(e.data.response).id)).find(Boolean),
    stopReason: string(object(selected.incomplete_details).reason) || undefined,
  };
}
