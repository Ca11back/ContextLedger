import type { Attachment } from '../attachment-contracts';
import { type Envelope, object } from '../contracts';
import { fileLimit } from './attachment-download';
import { capturedEvents } from './normalize/common';
import { bodyProtocol } from './normalize/protocol';

export type Candidate = Omit<Attachment, 'ordinal'> & { data?: string; url?: string };
const array = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const string = (v: unknown) => (typeof v === 'string' ? v : '');
const short = (v: unknown) =>
  string(v)
    .replace(/[\p{Cc}]/gu, '')
    .slice(0, 256);
const id = (v: unknown) => (Number.isSafeInteger(v) && Number(v) > 0 ? Number(v) : null);
export const uuid = /^[a-f\d]{8}-[a-f\d]{4}-4[a-f\d]{3}-[89ab][a-f\d]{3}-[a-f\d]{12}$/i;
export function validBatch(bytes: Uint8Array, source: string) {
  const batch = object(
    JSON.parse(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('utf8')),
  );
  if (
    batch.source !== source ||
    !uuid.test(string(batch.id)) ||
    !short(batch.instance) ||
    !id(batch.user) ||
    (batch.token !== null && !id(batch.token)) ||
    !['ingress', 'egress'].includes(string(batch.stage)) ||
    !Number.isSafeInteger(batch.attempt) ||
    !Array.isArray(batch.items) ||
    !batch.items.length ||
    batch.items.length > 64
  )
    throw new Error('invalid_batch');
  let count = 0,
    chars = 0;
  for (const raw of batch.items) {
    const item = object(raw);
    if (item.data !== undefined) {
      if (
        typeof item.data !== 'string' ||
        !item.data.startsWith('data:') ||
        item.data.length > Math.ceil(fileLimit / 3) * 4 + 256 ||
        ++count > 8
      )
        throw new Error('invalid_file');
      chars += item.data.length;
    }
  }
  if (chars > Math.ceil((2 * fileLimit) / 3) * 4 + 4096) throw new Error('invalid_total');
  return batch;
}

export function inputAttachments(env: Envelope, batch?: Record<string, unknown>): Candidate[] {
  const plan = object(env.capture?.attachments);
  if (!plan.batch) return [];
  const stage = plan.stage === 'ingress' ? 'ingress' : 'egress';
  if (
    !batch ||
    batch.id !== plan.batch ||
    batch.instance !== env.context.instanceId ||
    batch.source !== env.source ||
    batch.stage !== stage ||
    (stage === 'egress' && batch.attempt !== plan.attempt) ||
    batch.user !== id(object(env.report.user).id) ||
    batch.token !== id(object(env.report.token).id)
  ) {
    return [
      {
        direction: 'input',
        origin: stage,
        name: '',
        mime: '',
        reason: plan.batch === 'failed' ? 'failed' : 'unmatched',
      },
    ];
  }
  const items: Candidate[] = array(batch.items).map((raw) => {
    const item = object(raw);
    const enabled = item.kind === 'image' ? plan.images === true : plan.files === true;
    const reason =
      item.reason === 'reference' ||
      item.reason === 'size' ||
      item.reason === 'budget' ||
      item.reason === 'disabled'
        ? item.reason
        : undefined;
    return {
      direction: 'input',
      origin: stage,
      name: short(item.name),
      mime: short(item.mime),
      path: short(item.path),
      index: Number.isSafeInteger(item.index) ? Number(item.index) : undefined,
      size: id(item.size) ?? undefined,
      reason: reason ?? (!enabled ? 'disabled' : item.data ? undefined : 'invalid'),
      data: enabled ? string(item.data) : undefined,
    };
  });
  if (id(batch.omitted))
    items.push({
      direction: 'input',
      origin: stage,
      name: '另有 ' + String(batch.omitted) + ' 个附件',
      mime: '',
      reason: 'budget',
    });
  return items;
}

// Only typed fields are candidates. Never scan assistant text or dereference
// task.result.urls, which mixes generated results with arbitrary input URLs.
export function outputAttachments(env: Envelope): Candidate[] {
  const plan = object(env.capture?.attachments);
  const response = object(env.report.response);
  const events = capturedEvents(response.events);
  const protocol = bodyProtocol(env, events);
  const output: Candidate[] = [];
  const seen = new Set<string>();
  const add = (item: Candidate, key: string) => {
    if (output.length < 32 && key && !seen.has(key)) {
      seen.add(key);
      output.push(item);
    }
  };
  const ref = (name: string, path: string) =>
    add(
      {
        name: short(name),
        path: short(path),
        mime: '',
        origin: 'reference',
        direction: 'output',
        reason: 'reference',
      },
      path,
    );
  const image = (data: unknown, path: string, mime = 'image/png') => {
    if (!string(data) || plan.images !== true) return;
    add(
      { direction: 'output', origin: 'inline', name: '', mime, path, data: string(data) },
      string(data),
    );
  };
  const body = object(response.body);
  if (env.report.task) {
    array(object(object(env.report.task).result).urls)
      .slice(0, 32)
      .forEach((_, i) => {
        ref('任务链接 ' + (i + 1), 'task.result.urls.' + i);
      });
    return output;
  }
  if (
    !response.status ||
    Number(response.status) < 200 ||
    Number(response.status) >= 300 ||
    env.report.error
  )
    return [];
  if (protocol === 'openai_image') {
    array(body.data)
      .slice(0, 32)
      .forEach((v, i) => {
        const entry = object(v);
        const path = 'data.' + i;
        if (entry.b64_json) image(entry.b64_json, path + '.b64_json');
        else if (string(entry.url)) {
          if (plan.images === true)
            add(
              {
                direction: 'output',
                origin: 'download',
                name: '',
                mime: '',
                path: path + '.url',
                url: string(entry.url),
              },
              path,
            );
          else ref('图片链接', path + '.url');
        }
      });
    for (const event of events)
      if (['image_generation.completed', 'image_edit.completed'].includes(event.type))
        image(event.data.b64_json, event.type);
  }
  if (protocol === 'openai_responses') {
    const visit = (v: unknown, path: string) => {
      const item = object(v);
      if (item.type === 'image_generation_call' && item.status === 'completed')
        image(item.result, path + '.result');
      if (item.type === 'message')
        for (const part of array(item.content))
          for (const a of array(object(part).annotations)) {
            const annotation = object(a);
            if (annotation.type === 'container_file_citation' && string(annotation.file_id))
              ref(
                string(annotation.filename),
                string(annotation.container_id) + '/' + string(annotation.file_id),
              );
          }
    };
    array(body.output).forEach((item, i) => {
      visit(item, 'output.' + i);
    });
    for (const { type, data } of events) {
      if (type === 'response.output_item.done')
        visit(data.item, 'output.' + String(data.output_index));
      if (type === 'response.completed')
        array(object(data.response).output).forEach((item, i) => {
          visit(item, 'output.' + i);
        });
    }
  }
  if (protocol === 'gemini')
    for (const message of [body, ...events.map((e) => e.data)]) {
      for (const candidate of array(message.candidates))
        for (const part of array(object(object(candidate).content).parts)) {
          const p = object(part),
            inline = object(p.inlineData ?? p.inline_data);
          const mime = string(inline.mimeType ?? inline.mime_type);
          if (mime.startsWith('image/'))
            image(inline.data, 'candidates.content.parts.inlineData', mime);
          const file = object(p.fileData ?? p.file_data);
          if (file.fileUri || file.file_uri)
            ref('文件引用', 'candidates.content.parts.fileData.' + output.length);
        }
    }
  return output;
}
