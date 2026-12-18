import { object } from '../../contracts';
import { array, type CapturedEvent, canonicalJson, string } from './common';
import type { ReplayTextPart } from './types';

interface ItemSnapshot {
  item: Record<string, unknown>;
  rank: number;
  complete: boolean;
  start?: StreamOrder;
}
interface ContentSnapshot {
  value: unknown;
  rank: number;
  complete: boolean;
  start?: StreamOrder;
}
interface StreamOrder {
  order: number;
  sequence?: number;
}
interface TextDelta extends StreamOrder {
  kind: ReplayTextPart['kind'];
  text: string;
}
interface OutputSlot {
  id: string;
  snapshots: ItemSnapshot[];
  content: Map<number, ContentSnapshot[]>;
  deltas: Map<number, TextDelta[]>;
  toolEvents?: (StreamOrder & { type: string; data: CapturedEvent['data'] })[];
  ambiguous: boolean;
}
interface ObservedItem {
  item: Record<string, unknown>;
  index: number;
  complete: boolean;
  ambiguous?: boolean;
  conflicted?: boolean;
  textParts?: ReplayTextPart[];
}
export interface ResponseOutputSnapshot {
  output: unknown[];
  complete: boolean;
  rank: number;
}

function position(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

export function responsesTextPart(value: unknown, complete: boolean): ReplayTextPart | null {
  const part = object(value);
  if (part.type === 'refusal' && typeof part.refusal === 'string')
    return { kind: 'refusal', text: part.refusal, complete };
  if (
    ['output_text', 'input_text', 'text'].includes(string(part.type)) &&
    typeof part.text === 'string'
  )
    return { kind: 'text', text: part.text, complete };
  return null;
}

function wirePart(kind: ReplayTextPart['kind'], text: string) {
  return kind === 'text' ? { type: 'output_text', text } : { type: 'refusal', refusal: text };
}

function appendAt<T>(map: Map<number, T[]>, index: number, value: T) {
  const existing = map.get(index);
  if (existing) existing.push(value);
  else map.set(index, [value]);
}

function partAt(slot: OutputSlot, index: number): ContentSnapshot & { ambiguous: boolean } {
  const snapshots = (slot.content.get(index) ?? []).sort((a, b) => b.rank - a.rank);
  const deltas = slot.deltas.get(index) ?? [];
  if (deltas.every((part) => part.sequence !== undefined))
    deltas.sort((a, b) => a.sequence! - b.sequence!);
  const deltaKind = deltas[0]?.kind;
  const mixedDeltas = deltas.some((part) => part.kind !== deltaKind);
  const best = snapshots[0];
  const sourceText = best && responsesTextPart(best.value, best.complete);
  const initial = snapshots.find((snapshot) => snapshot.start);
  const initialText = initial && responsesTextPart(initial.value, false);
  const deltaText = deltas.map((part) => part.text).join('');
  const startedText =
    initial?.start &&
    initialText &&
    initialText.kind === deltaKind &&
    deltas.every((part) => comesAfter(part, initial.start!))
      ? initialText.text + deltaText
      : deltaText;
  if (!best && deltaKind)
    return {
      value: wirePart(
        deltaKind,
        deltas
          .filter((part) => part.kind === deltaKind)
          .map((part) => part.text)
          .join(''),
      ),
      rank: 0,
      complete: false,
      ambiguous: mixedDeltas,
    };
  if (best && !sourceText) return { ...best, ambiguous: deltas.length !== 0 };
  const ambiguous =
    mixedDeltas ||
    (sourceText &&
      snapshots.slice(1).some(({ value, complete }) => {
        const other = responsesTextPart(value, complete);
        return (
          !other ||
          sourceText.kind !== other.kind ||
          (complete && sourceText.complete
            ? sourceText.text !== other.text
            : !(sourceText.text.startsWith(other.text) || other.text.startsWith(sourceText.text)))
        );
      })) ||
    (Boolean(sourceText && deltaKind) && sourceText!.kind !== deltaKind);
  if (
    !deltaKind ||
    !startedText ||
    mixedDeltas ||
    (sourceText &&
      (sourceText.complete ||
        (sourceText.text && !startedText.startsWith(sourceText.text)) ||
        sourceText.kind !== deltaKind))
  )
    return {
      ...best!,
      ambiguous: Boolean(
        ambiguous ||
          (sourceText?.text &&
            deltaText &&
            !sourceText.text.startsWith(startedText) &&
            !startedText.startsWith(sourceText.text)),
      ),
    };
  return {
    value: wirePart(deltaKind, startedText),
    rank: 0,
    complete: false,
    ambiguous: Boolean(ambiguous),
  };
}

function comesAfter(event: StreamOrder, start: StreamOrder) {
  return event.sequence !== undefined && start.sequence !== undefined
    ? event.sequence > start.sequence
    : event.order > start.order;
}

function itemContent({
  id: _id,
  status: _status,
  metadata: _metadata,
  ...item
}: Record<string, unknown>) {
  return canonicalJson(item);
}

// An input.done finishes the arguments, not the call. Keep the original
// completion state so recovered fragments supply no new linking evidence.
function withToolInput(slot: OutputSlot, best: ItemSnapshot) {
  const { item } = best;
  if (best.complete || slot.ambiguous || !slot.toolEvents) return item;
  const custom = item.type === 'custom_tool_call';
  if (!custom && item.type !== 'function_call') return item;
  const key = custom ? 'input' : 'arguments';
  const prefix = custom ? 'response.custom_tool_call_input.' : 'response.function_call_arguments.';
  const parts = slot.toolEvents.filter((event) => event.type.startsWith(prefix));
  if (parts.every((part) => part.sequence !== undefined))
    parts.sort((a, b) => a.sequence! - b.sequence!);
  const done = parts.find((part) => part.type.endsWith('.done'))?.data[key];
  if (typeof done === 'string') return { ...item, [key]: done };
  const added = slot.snapshots.find(
    (snapshot) => snapshot.start && snapshot.item.type === item.type,
  );
  const deltas = parts.filter((part) => part.type.endsWith('.delta'));
  if (!deltas.length) return item;
  const initial =
    added?.start && deltas.every((part) => comesAfter(part, added.start!))
      ? string(added.item[key])
      : '';
  const text = initial + deltas.map((part) => string(part.data.delta)).join('');
  return text.startsWith(string(item[key])) ? { ...item, [key]: text } : item;
}

/** Assemble received message text and tool inputs by output item. */
export function observedResponsesOutput(
  snapshots: ResponseOutputSnapshot[],
  events: CapturedEvent[],
): ObservedItem[] {
  const slots = new Map<number, OutputSlot>();
  const ids = new Map<string, number>();
  const conflicts = new Set<string>();
  function slotAt(index: number): OutputSlot {
    let slot = slots.get(index);
    if (!slot) {
      slot = { id: '', snapshots: [], content: new Map(), deltas: new Map(), ambiguous: false };
      slots.set(index, slot);
    }
    return slot;
  }
  function register(index: number, id: string) {
    if (!id) return;
    const slot = slotAt(index);
    const other = ids.get(id);
    if (other !== undefined && other !== index) {
      conflicts.add(id);
      slotAt(other).ambiguous = true;
      slot.ambiguous = true;
    } else ids.set(id, index);
    if (slot.id && slot.id !== id) slot.ambiguous = true;
    else slot.id = id;
  }
  function addSnapshot(
    index: number,
    item: Record<string, unknown>,
    rank: number,
    complete: boolean,
    start?: StreamOrder,
  ) {
    const slot = slotAt(index);
    const id = string(item.id);
    if (slot.id && id && slot.id !== id) return;
    slot.snapshots.push({ item, rank, complete, start });
  }
  const unique: CapturedEvent[] = [];
  const sequences = new Map<number, CapturedEvent>();
  for (const event of events) {
    const sequence = position(event.data.sequence_number);
    const earlier = sequence === undefined ? undefined : sequences.get(sequence);
    if (earlier) {
      if (
        earlier.type !== event.type ||
        canonicalJson(earlier.data) !== canonicalJson(event.data)
      ) {
        for (const conflict of [earlier, event]) {
          const index = position(conflict.data.output_index);
          const id = string(conflict.data.item_id) || string(object(conflict.data.item).id);
          if (index !== undefined) slotAt(index).ambiguous = true;
          if (id) conflicts.add(id);
        }
      }
      continue;
    }
    if (sequence !== undefined) sequences.set(sequence, event);
    unique.push(event);
  }
  for (const snapshot of snapshots.sort((a, b) => b.rank - a.rank))
    for (const [index, value] of snapshot.output.entries()) {
      const item = object(value);
      register(index, string(item.id));
      const complete =
        item.status === 'completed' || (snapshot.complete && item.status === undefined);
      addSnapshot(index, item, complete ? snapshot.rank : Math.min(30, snapshot.rank), complete);
    }
  for (const { type, data } of unique) {
    const index = position(data.output_index);
    if (index === undefined) continue;
    const id = string(data.item_id) || string(object(data.item).id);
    if (type.startsWith('response.output_item.')) {
      register(index, id);
      slotAt(index);
    }
  }
  // Text events can be all that survived capture. Use their explicit item position if available.
  for (const { type, data } of unique) {
    const index = position(data.output_index);
    if (
      index !== undefined &&
      (type.startsWith('response.output_text.') ||
        type.startsWith('response.refusal.') ||
        type.startsWith('response.content_part.'))
    ) {
      slotAt(index);
      register(index, string(data.item_id));
    }
  }
  for (const id of conflicts) {
    const index = ids.get(id);
    if (index !== undefined) slotAt(index).ambiguous = true;
  }
  let fallbackIndex = 0;
  for (const [order, { type, data }] of unique.entries()) {
    const wireItem = data.item;
    const item = object(wireItem);
    const id = string(data.item_id) || string(item.id);
    const announcedIndex = position(data.output_index);
    const streamOrder = { order, sequence: position(data.sequence_number) };
    let index = announcedIndex ?? (conflicts.has(id) ? undefined : ids.get(id));
    const contentIndex = position(data.content_index);
    const textEvent =
      type.startsWith('response.output_text.') ||
      type.startsWith('response.refusal.') ||
      type.startsWith('response.content_part.');
    if (
      index === undefined &&
      id &&
      !conflicts.has(id) &&
      textEvent &&
      contentIndex !== undefined
    ) {
      while (slots.has(fallbackIndex)) fallbackIndex++;
      index = fallbackIndex++;
      register(index, id);
      slotAt(index).ambiguous = true;
    }
    if (type === 'response.output_item.added' || type === 'response.output_item.done') {
      if (wireItem === undefined) continue;
      if (index === undefined) {
        if (type !== 'response.output_item.done') continue;
        // Legacy item.done events did not always include their position.
        while (slots.has(fallbackIndex)) fallbackIndex++;
        index = fallbackIndex++;
        register(index, id);
        slotAt(index).ambiguous = true;
      }
      const complete =
        type === 'response.output_item.done' &&
        (item.status === undefined || item.status === 'completed');
      addSnapshot(
        index,
        item,
        complete ? 45 : item.status === 'in_progress' ? 10 : 15,
        complete,
        type.endsWith('.added') ? streamOrder : undefined,
      );
      continue;
    }
    if (
      index !== undefined &&
      /^response\.(?:custom_tool_call_input|function_call_arguments)\.(?:delta|done)$/.test(type)
    ) {
      const slot = slotAt(index);
      if (id && slot.id && id !== slot.id) continue;
      slot.toolEvents ??= [];
      slot.toolEvents.push({ type, data, ...streamOrder });
      continue;
    }
    if (!textEvent || index === undefined || contentIndex === undefined) continue;
    const slot = slotAt(index);
    if (id && slot.id && id !== slot.id) continue;
    if (type === 'response.content_part.added' || type === 'response.content_part.done') {
      const complete = type.endsWith('.done');
      if (data.part !== undefined)
        appendAt(slot.content, contentIndex, {
          value: data.part,
          rank: complete ? 35 : 5,
          complete,
          ...(!complete && { start: streamOrder }),
        });
      continue;
    }
    const kind = type.startsWith('response.output_text.')
      ? 'text'
      : type.startsWith('response.refusal.')
        ? 'refusal'
        : null;
    if (!kind) continue;
    if (type.endsWith('.delta') && typeof data.delta === 'string') {
      appendAt(slot.deltas, contentIndex, { kind, text: data.delta, ...streamOrder });
    } else if (type.endsWith('.done')) {
      const text = kind === 'text' ? data.text : data.refusal;
      if (typeof text === 'string')
        appendAt(slot.content, contentIndex, {
          value: wirePart(kind, text),
          rank: 40,
          complete: true,
        });
    }
  }
  return [...slots]
    .sort(([a], [b]) => a - b)
    .flatMap(([index, slot]) => {
      if (slot.id && conflicts.has(slot.id) && ids.get(slot.id) !== index) return [];
      const sorted = slot.snapshots.sort((a, b) => b.rank - a.rank);
      const best = sorted[0];
      if (!best && !slot.content.size && !slot.deltas.size) return [];
      const item = best?.item ?? { type: 'message', role: 'assistant', id: slot.id };
      const type = string(item.type) || (item.role ? 'message' : '');
      if (type !== 'message' || item.role !== 'assistant')
        return [
          {
            item: best ? withToolInput(slot, best) : item,
            index,
            complete: best?.complete ?? false,
            ambiguous: slot.ambiguous,
            conflicted:
              slot.ambiguous ||
              sorted.some(
                (snapshot) =>
                  snapshot.complete &&
                  best?.complete &&
                  itemContent(snapshot.item) !== itemContent(item),
              ),
          },
        ];
      const phases = new Set(
        sorted.flatMap(({ item }) => (item.phase == null ? [] : [item.phase])),
      );
      const ambiguous =
        slot.ambiguous ||
        phases.size > 1 ||
        sorted.some(
          ({ item }) => item.role !== 'assistant' || (item.type ?? 'message') !== 'message',
        );
      for (const snapshot of sorted) {
        if (snapshot.item.role !== 'assistant' || (snapshot.item.type ?? 'message') !== 'message')
          continue;
        const content = snapshot.item.content;
        const values = typeof content === 'string' ? [wirePart('text', content)] : array(content);
        for (const [partIndex, value] of values.entries())
          appendAt(slot.content, partIndex, {
            value,
            rank: snapshot.rank,
            complete: snapshot.complete,
            start: snapshot.start,
          });
      }
      const positions = [...new Set([...slot.content.keys(), ...slot.deltas.keys()])].sort(
        (a, b) => a - b,
      );
      const parts = positions.map((partIndex) => partAt(slot, partIndex));
      const textParts = parts.map((part) => responsesTextPart(part.value, part.complete));
      const malformed =
        item.content !== undefined &&
        item.content !== null &&
        typeof item.content !== 'string' &&
        !Array.isArray(item.content);
      const known =
        !ambiguous && !malformed && parts.every((part, i) => !part.ambiguous && positions[i] === i);
      const complete = Boolean(best?.complete) && parts.every((part) => part.complete);
      return [
        {
          item: {
            ...item,
            ...(slot.id && { id: slot.id }),
            ...(phases.size === 1 && item.phase == null && { phase: phases.values().next().value }),
            content: malformed && !parts.length ? item.content : parts.map((part) => part.value),
          },
          index,
          complete,
          ambiguous: !known,
          conflicted: ambiguous || parts.some((part) => part.ambiguous),
          ...(known && textParts.every((part) => part !== null) && { textParts }),
        },
      ];
    });
}
