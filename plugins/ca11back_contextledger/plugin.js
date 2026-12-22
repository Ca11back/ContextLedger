// ContextLedger request plugin for new-api apiVersion 1.
// Sends eligible finished requests to a self-hosted ContextLedger service: https://github.com/Ca11back/ContextLedger
export const meta = {
  apiVersion: 1, key: 'ca11back_contextledger', name: 'ContextLedger', version: '0.4.0', optional: true,
  author: { name: 'Ca11back', url: 'https://github.com/Ca11back' },
  description: {
    en: 'ContextLedger: save readable request and reply content for admin audit',
    'zh-CN': 'ContextLedger：保存可读的请求和回复内容，供管理员审计',
  },
  configSchema: {
    type: 'object', properties: {
      url: { type: 'string', format: 'url', title: { en: 'Ingestion URL', 'zh-CN': '接收地址' } },
      token: { type: 'string', format: 'password', title: { en: 'Ingestion token', 'zh-CN': '上传令牌' } },
      source: { type: 'string', title: { en: 'Source identity', 'zh-CN': '来源名称' } },
      captureImages: {
        type: 'boolean', default: false,
        title: { en: 'Collect image attachments', 'zh-CN': '额外采集图片' },
        description: { en: 'Upload input images and process reported images. Existing reports may already include image data.', 'zh-CN': '上传输入图片，提取报告中的图片。关闭后常规报告仍可能包含图片数据。' },
      },
      captureFiles: {
        type: 'boolean', default: false,
        title: { en: 'Collect other attachments', 'zh-CN': '额外采集其他文件' },
        description: { en: 'Upload original documents, audio, video and other files. Uploads can add latency.', 'zh-CN': '上传文档、音视频等原文件，可能增加请求耗时。' },
      },
      compressImages: {
        type: 'boolean', default: true, visibleWhen: { captureImages: true },
        title: { en: 'Compress archived images', 'zh-CN': '有损压缩归档图片' },
        description: { en: 'Allow ContextLedger to keep a smaller WebP copy. Does not change model inputs.', 'zh-CN': '允许服务端保存较小的 WebP 副本，不修改模型输入。' },
      },
      imageQuality: {
        type: 'integer', default: 60, minimum: 1, maximum: 100,
        visibleWhen: { captureImages: true, compressImages: true },
        title: { en: 'WebP quality', 'zh-CN': 'WebP 质量' },
      },
      reportCategories: {
        type: 'string',
        title: { en: 'Request categories', 'zh-CN': '请求类别' },
        description: {
          en: 'Conversation requests include searches, compaction and failed attempts on supported routes.',
          'zh-CN': '会话相关请求包含支持的对话入口、搜索、上下文压缩及这些入口的失败请求。',
        },
        default: 'all',
        enum: ['all', 'conversation'],
        enumTitles: [
          { en: 'All eligible requests', 'zh-CN': '全部可记录请求' },
          { en: 'Conversation requests only', 'zh-CN': '仅会话相关请求' },
        ],
      },
      reportFilterMode: {
        type: 'string',
        title: { en: 'Reporting scope', 'zh-CN': '记录范围' },
        description: {
          en: 'An empty allowlist records nothing. An empty denylist excludes nothing.',
          'zh-CN': '白名单只记录命中的请求，留空则都不记录。黑名单跳过命中的请求，留空则不排除。',
        },
        default: 'off',
        enum: ['off', 'allowlist', 'denylist'],
        enumTitles: [
          { en: 'No identity filter', 'zh-CN': '不筛选' },
          { en: 'Only record listed (allowlist)', 'zh-CN': '仅记录名单（白名单）' },
          { en: 'Exclude listed (denylist)', 'zh-CN': '排除名单（黑名单）' },
        ],
      },
      reportUserIds: {
        type: 'array',
        title: { en: 'User IDs', 'zh-CN': '用户 ID' },
        description: {
          en: 'Enter one numeric user ID per line. A matching user ID covers all of that user’s keys.',
          'zh-CN': '每行一个用户 ID。命中用户时，覆盖该用户的所有 Key。',
        },
        items: { type: 'string', title: { en: 'User ID', 'zh-CN': '用户 ID' }, pattern: '^[1-9][0-9]*$' },
        visibleWhen: { reportFilterMode: ['allowlist', 'denylist'] },
      },
      reportTokenIds: {
        type: 'array',
        title: { en: 'API token IDs', 'zh-CN': '令牌 ID（Key ID）' },
        description: {
          en: 'Enter one numeric token ID per line. Keep API key secrets out of this field. Either a user or a token ID can match.',
          'zh-CN': '每行一个数字 ID。请勿填写 API Key 密文。用户 ID 或令牌 ID 命中任意一项即可。',
        },
        items: { type: 'string', title: { en: 'API token ID', 'zh-CN': '令牌 ID（Key ID）' }, pattern: '^[1-9][0-9]*$' },
        visibleWhen: { reportFilterMode: ['allowlist', 'denylist'] },
      },
    }, required: ['url', 'token', 'source'],
  },
};
// Report bodies face the client, whereas format can name the final upstream.
// Never copy a path, model segment or query string into the archive.
const conversationEntries = ['openai', 'openai_responses', 'openai_responses_compaction', 'claude', 'gemini', 'openai_alpha_search', 'deepseek_tools'];
export function isEntryCategory(value) {
  return conversationEntries.includes(value) ||
    ['completion', 'moderation', 'embedding', 'rerank', 'openai_audio', 'openai_image', 'openai_realtime', 'task', 'mj_proxy', 'other'].includes(value);
}
function entryCategory(ctx, record) {
  if (record.task) return 'task';
  const path = ctx.path;
  if (typeof path !== 'string' || !path) return undefined;
  switch (path) {
    case '/pg/chat/completions':
    case '/v1/chat/completions': return 'openai';
    case '/v1/responses': return 'openai_responses';
    case '/v1/responses/compact': return 'openai_responses_compaction';
    case '/v1/messages': return 'claude';
    case '/v1/alpha/search': return 'openai_alpha_search';
    case '/v1/tools/search':
    case '/v1/tools/fetch': return 'deepseek_tools';
    case '/v1/completions': return 'completion';
    case '/v1/moderations': return 'moderation';
    case '/v1/embeddings': return 'embedding';
    case '/v1/rerank': return 'rerank';
    case '/v1/realtime': return 'openai_realtime';
    case '/v1/edits': return 'openai_image';
  }
  if (/^\/v1(?:beta)?\/models\/[^/]+:(?:generateContent|streamGenerateContent)$/.test(path)) return 'gemini';
  if (/^\/v1(?:beta)?\/models\/[^/]+:(?:embedContent|batchEmbedContents)$/.test(path) ||
      /^\/v1\/engines\/[^/]+\/embeddings$/.test(path)) return 'embedding';
  if (path.startsWith('/v1/audio/')) return 'openai_audio';
  if (path.startsWith('/v1/images/')) return 'openai_image';
  if (/^\/(?:[^/]+\/)?mj\//.test(path)) return 'mj_proxy';
  if (/^\/v1\/(?:tasks|videos)\//.test(path) || ctx.format === 'task') return 'task';
  return 'other';
}
function utf8Length(value) { return new TextEncoder().encode(value).length; }
// Per-call budgets only; parsed host JSON and ordinary strings are never mutated.
function stripEncrypted(record) {
  const original = JSON.stringify(record);
  const byteLimit = 32 * 1024 * 1024;
  if (original.length > byteLimit) throw new Error('contextledger_profile_budget');
  const originalBytes = utf8Length(original);
  if (originalBytes > byteLimit) throw new Error('contextledger_profile_budget');
  const budget = { nodes: 0, fields: 0, removed: 0 };
  function visit(value, depth) {
    if (++budget.nodes > 250000 || depth > 96) throw new Error('contextledger_profile_budget');
    if (value === null || typeof value !== 'object') return value;
    const clone = Array.isArray(value) ? [] : Object.create(null);
    for (const key of Object.keys(value)) {
      if (!Array.isArray(value) && key === 'encrypted_content') {
        budget.fields++; budget.removed += utf8Length(JSON.stringify(value[key]));
      } else Object.defineProperty(clone, key, { value: visit(value[key], depth + 1), enumerable: true, writable: true, configurable: true });
    }
    return clone;
  }
  return { report: visit(record, 0), originalBytes, fields: budget.fields, removedBytes: budget.removed };
}
function object(value) { return value !== null && typeof value === 'object' && !Array.isArray(value); }
function keysWithin(value, keys) { return object(value) && Object.keys(value).every(key => keys.indexOf(key) !== -1); }
function same(a, b) { return JSON.stringify(a) === JSON.stringify(b); }
function eventType(event) {
  if (!object(event) || !object(event.data)) return '';
  if (event.event !== undefined && event.event !== event.data.type) return '';
  return typeof event.data.type === 'string' ? event.data.type : '';
}
function stripResponsesObfuscation(ctx, report) {
  const response = report.response;
  if ((ctx.entry ?? ctx.format) !== 'openai_responses' || !object(response) || response.stream !== true || !Array.isArray(response.events)) return 0;
  let removed = 0;
  for (const event of response.events) {
    const type = eventType(event);
    if (!type.startsWith('response.') || !type.endsWith('.delta') || typeof event.data.obfuscation !== 'string') continue;
    delete event.data.obfuscation;
    removed++;
  }
  return removed;
}
function finalEvents(ctx, report, residue, omissions) {
  const response = report.response;
  const events = object(response) && Array.isArray(response.events) ? response.events : [];
  const result = { mode: !object(response) ? 'no_response' : response.stream === true ? 'events_retained' : 'nonstream', reason: 'not_streaming', origin: 'reported', omitted_events: 0, omitted_event_json_bytes: 0, retained_events: events.length };
  const retain = reason => { result.reason = reason; return result; };
  if (!object(response) || response.stream !== true) return result;
  if ((ctx.entry ?? ctx.format) !== 'openai_responses') return retain('unsupported_protocol');
  if (response.truncated !== false) return retain('host_truncated_or_unknown');
  if (report.error || !(response.status >= 200 && response.status < 300)) return retain('reported_error');
  if (!events.length) return retain('missing_events');
  const terminals = events.map((event, index) => eventType(event) === 'response.completed' ? index : -1).filter(index => index !== -1);
  if (terminals.length !== 1) return retain(terminals.length ? 'ambiguous_final' : 'missing_final');
  const terminalIndex = terminals[0], terminal = events[terminalIndex], final = terminal.data.response;
  if (!object(final) || final.status !== 'completed' || !Array.isArray(final.output) || final.error || final.incomplete_details) return retain('incomplete_final');
  if (response.body !== undefined && !same(response.body, final)) return retain('existing_body_differs');
  if (final.output.some(item => !object(item) || (item.status !== undefined && item.status !== 'completed'))) return retain('incomplete_output');
  const ids = final.output.map(item => item.id).filter(id => id !== undefined);
  if (new Set(ids).size !== ids.length) return retain('ambiguous_output');
  const removable = new Set(), deltas = new Map();
  function save(index, type, position, value) { residue.push({ event_index: index, event_type: type, position, value }); }
  function extras(index, type, value, allowed, prefix) {
    for (const key of Object.keys(value)) if (allowed.indexOf(key) === -1) {
      save(index, type, prefix + '.' + key, value[key]);
    }
  }
  function members(index, type, partial, target, prefix, skeleton) {
    if (!object(partial) || !object(target)) { save(index,type,prefix,partial); return; }
    for (const key of Object.keys(partial)) {
      const value = partial[key];
      if (Object.prototype.hasOwnProperty.call(target,key) && same(value,target[key])) continue;
      const transition = key === 'status' && ['queued','in_progress'].indexOf(value) !== -1 && target.status === 'completed';
      const initial = skeleton && ((key === 'output' || key === 'content' || key === 'summary') && Array.isArray(value) && value.length === 0 || (key === 'input' && target.type === 'custom_tool_call' || key === 'arguments' && target.type === 'function_call' || key === 'text' && ['output_text','summary_text'].indexOf(target.type) !== -1 || key === 'refusal' && target.type === 'refusal') && value === '');
      const lifecycle = prefix === 'data.response' && (key === 'usage' || key === 'completed_at' || key === 'incomplete_details') && value === null;
      if (transition || initial || lifecycle) omissions.lifecycle++;
      else save(index,type,prefix + '.' + key,value);
    }
  }
  function visibleItem(partial, target, skeleton) {
    if (!object(partial) || !object(target)) return false;
    const key = partial.type === 'function_call' ? 'arguments' : partial.type === 'custom_tool_call' ? 'input' : partial.type === 'refusal' ? 'refusal' : ['output_text','summary_text'].indexOf(partial.type) !== -1 ? 'text' : null;
    if (key && partial[key] !== undefined && !(skeleton && partial[key] === '') && partial[key] !== target[key]) return false;
    for (const name of ['content','summary']) if (Array.isArray(partial[name])) {
      if (!Array.isArray(target[name]) || partial[name].length > target[name].length) return false;
      for (let i = 0; i < partial[name].length; i++) if (!visibleItem(partial[name][i],target[name][i],skeleton)) return false;
    }
    return true;
  }
  const base = ['type','sequence_number'];
  function itemFor(data) {
    if (!Number.isInteger(data.output_index) || data.output_index < 0) return null;
    const item = final.output[data.output_index];
    if (!object(item) || (data.item_id !== undefined && data.item_id !== item.id)) return null;
    return item;
  }
  function stringTarget(type, data) {
    const item = itemFor(data); if (!item) return null;
    if (type.indexOf('response.function_call_arguments.') === 0) return item.type === 'function_call' && typeof item.arguments === 'string' ? [String(data.output_index) + ':arguments', item.arguments, 'arguments'] : null;
    if (type.indexOf('response.custom_tool_call_input.') === 0) return item.type === 'custom_tool_call' && typeof item.input === 'string' ? [String(data.output_index) + ':input', item.input, 'input'] : null;
    const summary = type.indexOf('response.reasoning_summary_text.') === 0;
    const position = summary ? data.summary_index : data.content_index;
    const parts = summary ? item.summary : item.content;
    if (!Number.isInteger(position) || position < 0 || !Array.isArray(parts) || !object(parts[position])) return null;
    const part = parts[position], property = type.indexOf('response.refusal.') === 0 ? 'refusal' : 'text';
    const expectedType = summary ? 'summary_text' : property === 'text' ? 'output_text' : 'refusal';
    if (part.type !== expectedType || typeof part[property] !== 'string') return null;
    return [data.output_index + ':' + (summary ? 'summary' : 'content') + ':' + position + ':' + property, part[property], property];
  }
  const stringFamilies = ['response.output_text.', 'response.refusal.', 'response.function_call_arguments.', 'response.custom_tool_call_input.', 'response.reasoning_summary_text.'];
  for (let index = 0; index < events.length; index++) {
    const event = events[index], type = eventType(event), data = object(event) ? event.data : null;
    if (type === 'error' || /^response\.(failed|incomplete|cancelled|error)$/.test(type) || (object(event) && (event.event === 'error' || /^response\.(failed|incomplete|cancelled|error)$/.test(event.event || '')))) return retain('interrupted_or_error');
    if (!type) continue;
    if (type.endsWith('.delta') && !stringFamilies.some(family => type === family + 'delta')) return retain('unknown_content_delta');
    const knownType = ['response.completed','response.created','response.in_progress','response.output_item.added','response.output_item.done','response.content_part.added','response.content_part.done','response.reasoning_summary_part.added','response.reasoning_summary_part.done'].indexOf(type) !== -1 || stringFamilies.some(family => type === family + 'delta' || type === family + 'done');
    if (knownType) extras(index,type,event,['event','data'],'event');
    if (type === 'response.completed') {
      extras(index,type,data,base.concat(['response']),'data'); removable.add(index);
      continue;
    }
    if (type === 'response.created' || type === 'response.in_progress') {
      if (index > terminalIndex) return retain('events_after_final');
      if (!object(data.response)) return retain('lifecycle_coverage_unproven');
      members(index,type,data.response,final,'data.response',true);
      extras(index,type,data,base.concat(['response']),'data'); removable.add(index);
      continue;
    }
    if (stringFamilies.some(family => type === family + 'delta' || type === family + 'done')) {
      if (index > terminalIndex) return retain('events_after_final');
      const target = stringTarget(type, data);
      if (!target) return retain('visible_coverage_unproven');
      const delta = type.endsWith('.delta'), property = delta ? 'delta' : target[2];
      // Unknown auxiliary fields keep their event even when visible content is covered.
      extras(index,type,data,base.concat(['output_index','item_id','content_index','summary_index',property]),'data');
      if (typeof data[property] !== 'string') return retain('visible_coverage_unproven');
      if (delta) {
        const previous = deltas.get(target[0]);
        deltas.set(target[0], { value: (previous ? previous.value : '') + data.delta, final: target[1] });
      } else if (data[property] !== target[1]) return retain('visible_coverage_mismatch');
      removable.add(index);
      continue;
    }
    if (type === 'response.output_item.added' || type === 'response.output_item.done') {
      if (index > terminalIndex) return retain('events_after_final');
      const item = itemFor(data);
      if (!item || !object(data.item) || data.item.id !== item.id || data.item.type !== item.type || !visibleItem(data.item,item,type.endsWith('.added'))) return retain('item_coverage_unproven');
      members(index,type,data.item,item,'data.item',type.endsWith('.added'));
      extras(index,type,data,base.concat(['output_index','item']),'data'); removable.add(index);
      continue;
    }
    if (['response.content_part.added','response.content_part.done','response.reasoning_summary_part.added','response.reasoning_summary_part.done'].indexOf(type) !== -1) {
      if (index > terminalIndex) return retain('events_after_final');
      const item = itemFor(data), summary = type.indexOf('response.reasoning_summary_part.') === 0;
      const position = summary ? data.summary_index : data.content_index;
      const parts = item && (summary ? item.summary : item.content);
      if (!Number.isInteger(position) || position < 0 || !Array.isArray(parts) || !object(data.part) || !object(parts[position]) || data.part.type !== parts[position].type || !visibleItem(data.part,parts[position],type.endsWith('.added'))) return retain('part_coverage_unproven');
      members(index,type,data.part,parts[position],'data.part',type.endsWith('.added'));
      extras(index,type,data,base.concat(['output_index','item_id',summary ? 'summary_index' : 'content_index','part']),'data'); removable.add(index);
    }
  }
  for (const value of deltas.values()) if (value.value !== value.final) return retain('visible_coverage_mismatch');
  // Preserve output-only tools/parameters/unknown fields in the complete final response.
  response.body = final;
  response.events = events.filter((event, index) => !removable.has(index));
  result.mode = 'final_snapshot'; result.origin = 'response.completed'; result.reason = 'verified_final_coverage';
  result.omitted_events = removable.size;
  result.omitted_event_json_bytes = events.reduce((bytes, event, index) => bytes + (removable.has(index) ? utf8Length(JSON.stringify(event)) : 0), 0);
  result.retained_events = response.events.length;
  return result;
}
export function normalizeReport(ctx, record) {
  const stripped = stripEncrypted(record);
  const residue = [], omissions = { lifecycle: 0, obfuscation: stripResponsesObfuscation(ctx, stripped.report) };
  const response = finalEvents(ctx, stripped.report, residue, omissions);
  if (response.mode !== 'final_snapshot') { residue.length = 0; omissions.lifecycle = 0; }
  return { report: stripped.report, capture: {
    profile: 'readable-v1', input_capture_bytes: stripped.originalBytes,
    encrypted_content: { removed_fields: stripped.fields, removed_value_json_bytes: stripped.removedBytes }, response, lifecycle_residue: residue, lifecycle_omissions: omissions,
  } };
}
function pluginCount(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}
// Keep the same safe projection as the public New API log, without copying its patch details.
function summarizeRequestPlugins(entries) {
  if (!Array.isArray(entries) || !entries.length) return undefined;
  const limit = 12, steps = [];
  let truncated = entries.length > limit;
  for (const entry of entries.slice(0, limit)) {
    if (!object(entry)) continue;
    const { plugin, stage, rejected, unchecked, changes, more_changes, masked } = entry;
    if ((pluginCount(entry.truncated) ?? 0) > 0) truncated = true;
    if (typeof plugin !== 'string' || !/^(?!nap_|sk-)[a-z][a-z0-9_-]{0,63}$/i.test(plugin) ||
      !['ingress', 'request', 'outbound', 'reply', 'egress'].includes(stage)) continue;
    const step = { plugin, stage };
    if (object(rejected) && Object.keys(rejected).length) step.action = 'reject';
    else if (unchecked === true) step.action = 'unchecked';
    const moreChanges = pluginCount(more_changes);
    const changeCount = Array.isArray(changes) ? pluginCount(changes.length + (moreChanges ?? 0)) : moreChanges;
    if (changeCount !== undefined) step.changes = changeCount;
    const maskedCount = pluginCount(masked);
    if (maskedCount !== undefined) step.masked = maskedCount;
    steps.push(step);
  }
  return steps.length || truncated ? { steps, truncated } : undefined;
}
function selectWrapper(value, fields) {
  if (!object(value)) return value;
  const selected = {};
  for (const key of fields) {
    if (Object.prototype.hasOwnProperty.call(value, key) && value[key] !== undefined)
      selected[key] = value[key];
  }
  return selected;
}
const usageFields = [
  'promptTokens', 'completionTokens', 'cacheTokens', 'cacheWriteTokens', 'cacheCreationTokens',
  'cacheCreationTokens5m', 'cacheCreationTokens1h', 'cacheCreationTokens12h', 'inputTokensTotal',
  'totalTokens', 'textInput', 'textOutput', 'audioInput', 'audioOutput', 'audioInputTokenCount',
  'imageOutput', 'imageCacheTokens', 'imageCount',
];
function selectReport(record) {
  const selected = selectWrapper(record, [
    'requestId', 'user', 'token', 'startedAt', 'durationMs', 'firstResponseMs',
    'request', 'response', 'usage', 'cost', 'error', 'task',
  ]);
  const wrappers = {
    user: ['id', 'username'],
    token: ['id', 'name'],
    request: ['body', 'media'],
    response: ['status', 'stream', 'body', 'events', 'truncated'],
    usage: usageFields,
    cost: ['quota', 'usd'],
    error: ['status', 'code', 'type', 'message'],
    task: ['id', 'status', 'reason', 'finishedAt', 'result'],
  };
  for (const key of Object.keys(wrappers)) {
    if (Object.prototype.hasOwnProperty.call(selected, key))
      selected[key] = selectWrapper(selected[key], wrappers[key]);
  }
  if (object(selected.task) && object(selected.task.result)) {
    const result = selectWrapper(selected.task.result, ['urls', 'texts', 'truncated']);
    if (Array.isArray(result.texts))
      result.texts = result.texts.map(text => selectWrapper(text, ['path', 'text']));
    selected.task.result = result;
  }
  for (const [wrapper, key] of [['user', 'username'], ['token', 'name']]) {
    if (object(selected[wrapper]) && typeof selected[wrapper][key] === 'string')
      selected[wrapper][key] = selected[wrapper][key].slice(0, 256);
  }
  return selected;
}
export function createEnvelope(ctx, record, uploadId) {
  const context = {};
  const entry = entryCategory(ctx, record);
  if (entry) context.entry = entry;
  for (const key of ['format', 'model', 'upstreamModel', 'group'])
    if (typeof ctx[key] === 'string') context[key] = ctx[key].slice(0, 256);
  if (object(ctx.channel) && Number.isSafeInteger(ctx.channel.id) && ctx.channel.id > 0)
    context.channelId = ctx.channel.id;
  if (object(ctx.instance) && typeof ctx.instance.id === 'string' && ctx.instance.id)
    context.instanceId = ctx.instance.id.slice(0, 256);
  const normalized = normalizeReport(context, selectReport(record));
  const attachments = attachmentPlan(ctx, record);
  if (attachments) normalized.capture.attachments = attachments;
  const requestPlugins = summarizeRequestPlugins(record.requestPlugins);
  if (requestPlugins) normalized.capture.request_plugins = requestPlugins;
  return { version: 2, upload_id: uploadId, source: ctx.config.source, context, capture: normalized.capture, report: normalized.report };
}
// flat-json-v1: post-order, nonoverlapping selected spans, independent of paths/UUID offsets.
export function partitionEnvelope(envelope) {
  const tokens = [], spans = [], prioritySpans = []; let position = 0, nodes = 0;
  function push(value) { tokens.push(value); position += value.length; return utf8Length(value); }
  function visit(value, depth, element, priority) {
    if (++nodes > 250000 || depth > 96) throw new Error('contextledger_profile_budget');
    const start = position, spanStart = spans.length; let bytes = 0;
    if (value === null || typeof value !== 'object') bytes = push(JSON.stringify(value));
    else {
      const array = Array.isArray(value); bytes += push(array ? '[' : '{'); let n = 0;
      for (const key of Object.keys(value)) {
        if (n++) bytes += push(',');
        if (!array) bytes += push(JSON.stringify(key) + ':');
        const high = priority || depth === 0 && key === 'capture' || depth === 1 && key === 'response' && value === envelope.report;
        const begin = position;
        bytes += visit(value[key], depth + 1, array, high);
        if (high && !priority) prioritySpans.push([begin,position]);
      }
      bytes += push(array ? ']' : '}');
    }
    if (spans.length === spanStart && bytes >= (element ? 256 : 1024)) spans.push([start, position, priority]);
    return bytes;
  }
  const envelopeBytes = visit(envelope,0,false,false);
  if (envelopeBytes > 32 * 1024 * 1024) throw new Error('contextledger_profile_budget');
  const serialized = tokens.join(''), recipe = [], refs = [], objects = [], indices = new Map(), priorities = new Set();
  function reference(data, priority) {
    const hash = utils.sha256(data), bytes = utf8Length(data);
    if (typeof hash !== 'string' || !/^[a-f0-9]{64}$/.test(hash)) throw new Error('contextledger_hash_unavailable');
    let index = indices.get(hash);
    if (index === undefined) {
      index = refs.length; indices.set(hash,index); refs.push([hash,bytes]); objects.push({hash,data,bytes});
      if (refs.length > 8192) throw new Error('contextledger_manifest_budget');
    }
    if (priority) priorities.add(index);
    recipe.push(['r',hash,bytes]);
  }
  function split(text, selected, priority, offset) {
    if (!selected && utf8Length(text) < 1024) { if (text) recipe.push(['l',text]); return; }
    for (let start = 0; start < text.length;) {
      let end = Math.min(text.length,start + 16384);
      if (end < text.length && text.charCodeAt(end - 1) >= 0xd800 && text.charCodeAt(end - 1) <= 0xdbff && text.charCodeAt(end) >= 0xdc00 && text.charCodeAt(end) <= 0xdfff) end--;
      const high = priority || prioritySpans.some(range => range[0] < offset + end && range[1] > offset + start);
      reference(text.slice(start,end),high); start = end;
    }
  }
  let end = 0;
  for (const span of spans) { split(serialized.slice(end,span[0]),false,false,end); split(serialized.slice(span[0],span[1]),true,span[2],span[0]); end = span[1]; }
  split(serialized.slice(end),false,false,end);
  if (recipe.length > 16384) throw new Error('contextledger_manifest_budget');
  const label = value => typeof value === 'string' ? value.slice(0,256) : '';
  const manifest = { wire_version:3,op:'manifest',source:envelope.source,upload_id:envelope.upload_id,envelope_hash:utils.sha256(serialized),envelope_bytes:envelopeBytes,recipe,priority:Array.from(priorities),hint:{request_id:label(envelope.report.requestId),context:{format:label(envelope.context.format),model:label(envelope.context.model)}} };
  const manifestBody = JSON.stringify(manifest);
  if (utf8Length(manifestBody) > 1048576) throw new Error('contextledger_manifest_budget');
  return { envelope, serialized, manifest, manifestBody, objects, refs };
}
export function createTransfer(ctx, record, uploadId) { return partitionEnvelope(createEnvelope(ctx,record,uploadId)); }
function objectBatch(transfer, missing) {
  const prefix = JSON.stringify({wire_version:3,op:'objects',source:transfer.manifest.source,upload_id:transfer.manifest.upload_id}).slice(0,-1) + ',"objects":[';
  const elements = [], seen = new Set();
  let size = utf8Length(prefix) + 2;
  for (const index of missing) {
    if (!Number.isInteger(index) || index < 0 || index >= transfer.objects.length || seen.has(index)) throw new Error('contextledger_invalid_ack');
    seen.add(index);
    const { hash, data } = transfer.objects[index];
    const element = JSON.stringify({hash,data}), elementBytes = utf8Length(element);
    if (elementBytes > 131072) throw new Error('contextledger_object_budget');
    const next = size + elementBytes + (elements.length ? 1 : 0);
    if (next > 1048576) break;
    elements.push(element);
    size = next;
  }
  if (!elements.length) throw new Error('contextledger_object_budget');
  const body = prefix + elements.join(',') + ']}';
  if (utf8Length(body) > 1048576) throw new Error('contextledger_object_budget');
  return body;
}

function reportFailure(phase, error, status) {
  if (phase === 'upload') {
    if (Number.isInteger(status) && status >= 100 && status <= 599) {
      return { phase, code: 'http_status', status };
    }
    return { phase, code: 'fetch_failed' };
  }
  switch (error?.message) {
    case 'contextledger_profile_budget': return { phase: 'prepare', code: 'profile_budget' };
    case 'contextledger_manifest_budget': return { phase: 'prepare', code: 'manifest_budget' };
    case 'contextledger_hash_unavailable': return { phase: 'prepare', code: 'hash_unavailable' };
    case 'contextledger_object_budget': return { phase: 'prepare', code: 'object_budget' };
    case 'contextledger_invalid_ack': return { phase: 'ack', code: 'invalid_ack' };
    default:
      return phase === 'ack' ? { phase, code: 'invalid_ack' } : { phase, code: 'unexpected' };
  }
}

// A null result means the saved list is malformed. Check every entry even after a match.
function reportIdMatch(ids, id) {
  if (ids === undefined) return false;
  if (!Array.isArray(ids)) return null;
  const idText = Number.isSafeInteger(id) && id > 0 ? String(id) : null;
  let match = false;
  for (const entry of ids) {
    if (typeof entry !== 'string' || !/^[1-9][0-9]*$/.test(entry)) return null;
    if (entry === idText) match = true;
  }
  return match;
}

function shouldReport(config, record) {
  const mode = config?.reportFilterMode;
  if (mode === undefined || mode === 'off') return true;
  if (mode !== 'allowlist' && mode !== 'denylist') return false;
  const userMatch = reportIdMatch(config.reportUserIds, record.user?.id);
  const tokenMatch = reportIdMatch(config.reportTokenIds, record.token?.id);
  if (userMatch === null || tokenMatch === null) return false;
  return mode === 'allowlist' ? userMatch || tokenMatch : !userMatch && !tokenMatch;
}

// Keep this proof in sync with the receiver. A warm acknowledgement can contain input
// history and gateway input charges. Neither establishes that output was generated.
export function isCodexPrewarmReport(ctx, record) {
  if ((ctx.entry ?? ctx.format) !== 'openai_responses' || record.error || record.task) return false;
  const body = record.request?.body;
  if (body?.type !== undefined && body.type !== 'response.create') return false;
  const encoded = body?.client_metadata?.['x-codex-turn-metadata'];
  if (typeof encoded !== 'string' || encoded.length > 32768) return false;
  let metadata;
  try { metadata = JSON.parse(encoded); } catch { return false; }
  if (typeof metadata?.thread_id !== 'string' || !metadata.thread_id.trim()) return false;
  if (!(metadata.request_kind === 'prewarm' && (body.generate === undefined || body.generate === false)) &&
      !(metadata.request_kind === 'turn' && body.generate === false)) return false;

  const response = record.response;
  if (!object(response) || !(response.status >= 200 && response.status < 300) || response.truncated !== false) return false;
  if (record.usage?.completionTokens !== undefined && record.usage.completionTokens !== 0) return false;
  function emptySnapshot(value) {
    return object(value) && !value.error && !value.incomplete_details &&
      Array.isArray(value.output) && value.output.length === 0 &&
      (value.output_text === undefined || value.output_text === '') &&
      (value.usage?.output_tokens === undefined || value.usage.output_tokens === 0) &&
      (value.usage?.output_tokens_details?.reasoning_tokens === undefined || value.usage.output_tokens_details.reasoning_tokens === 0);
  }
  let complete = false;
  let completedId;
  if (response.body !== undefined && response.body !== null) {
    if (!emptySnapshot(response.body) || response.body.status !== 'completed') return false;
    completedId = response.body.id;
    complete = true;
  }
  if (response.events !== undefined && !Array.isArray(response.events)) return false;
  let terminalSeen = false;
  for (const event of response.events || []) {
    const type = eventType(event);
    if (type === 'codex.rate_limits' || type === 'codex.response.metadata' || type === 'responsesapi.websocket_timing') continue;
    if (type !== 'response.created' && type !== 'response.in_progress' && type !== 'response.completed') return false;
    const snapshot = event.data.response;
    if (terminalSeen || !emptySnapshot(snapshot)) return false;
    if (completedId !== undefined && snapshot.id !== undefined && completedId !== snapshot.id) return false;
    if (snapshot.id !== undefined) completedId = snapshot.id;
    if (type === 'response.completed') {
      if (snapshot.status !== 'completed') return false;
      terminalSeen = true;
      complete = true;
    } else if (snapshot.status !== 'in_progress' && snapshot.status !== 'queued') return false;
  }
  return complete;
}

// No shared JS state between calls. A finding is public, so carry only an opaque
// correlation ID, never a file name, URL, user ID or credential.
function capturePrefix(ctx) {
  return 'cl.' + utils.sha256(ctx.instance.id).slice(0, 16) + '.';
}
function captureEnabled(ctx) {
  return ctx.config?.captureImages === true || ctx.config?.captureFiles === true;
}
function shortField(value) {
  // Only our data member may expand to media when the host streams this JSON.
  return typeof value === 'string' && !value.includes('[media:') ? value.slice(0, 256) : '';
}
function collect(ctx, req, stage) {
  const pass = { action: 'continue' };
  if (!captureEnabled(ctx) || ctx.format === 'embedding' || !ctx.instance?.id ||
      !shouldReport(ctx.config, ctx) || !categoryAllowed(ctx, {})) return pass;
  if (entryCategory(ctx, {}) === 'embedding' ||
      (entryCategory(ctx, {}) === 'openai_responses' && req.body?.generate === false)) return pass;
  const files = utils.attachments();
  if (!files.length) return pass;
  const id = utils.uuid();
  const prefix = capturePrefix(ctx);
  let budget = 16 * 1024 * 1024, refs = 0;
  const items = [];
  for (let i = files.length - 1; i >= 0 && items.length < 64; i--) {
    const f = files[i];
    const item = { index: i, name: shortField(f.filename), mime: shortField(f.mime),
      kind: f.kind, path: shortField(f.path), size: f.size };
    const capture = f.kind === 'image' ? ctx.config.captureImages : ctx.config.captureFiles;
    if (!f.ref) item.reason = 'reference';
    else if (capture !== true) item.reason = 'disabled';
    else if (!Number.isSafeInteger(f.size) || f.size <= 0 || f.size > 8 * 1024 * 1024) item.reason = 'size';
    else if (refs >= 8 || f.size > budget) item.reason = 'budget';
    else {
      refs++;
      budget -= f.size;
      item.data = f.ref;
    }
    items.push(item);
  }
  const batch = { id, source: ctx.config.source, instance: ctx.instance.id,
    user: ctx.user?.id ?? null, token: ctx.token?.id ?? null, stage,
    attempt: ctx.attempt, items: items.reverse(), omitted: files.length - items.length };
  if ([batch.source, batch.instance].some(s => typeof s !== 'string' || s.includes('[media:'))) return pass;
  let marker = 'failed';
  try {
    const res = utils.fetch({ url: ctx.config.url, method: 'POST',
      headers: { 'Content-Type': 'application/vnd.contextledger.attachments+json', Authorization: 'Bearer ' + ctx.config.token },
      body: JSON.stringify(batch) });
    if (res.status === 202) marker = id;
  } catch { /* optional capture must never reject the relay */ }
  return { action: 'continue', findings: [{ rule: 'attachments', category: prefix + marker, count: files.length }] };
}
export function ingress(ctx, req) {
  return req.form === true ? collect(ctx, req, 'ingress') : { action: 'continue' };
}
export function egress(ctx, req) {
  return collect(ctx, req, 'egress');
}
function attachmentPlan(ctx, record) {
  if (!captureEnabled(ctx) || !ctx.instance?.id) return;
  const plan = { images: ctx.config.captureImages === true, files: ctx.config.captureFiles === true,
    quality: ctx.config.compressImages === false ? 0 : (ctx.config.imageQuality ?? 60) };
  const prefix = capturePrefix(ctx);
  const matches = [];
  for (const step of record.requestPlugins || []) {
    if (step.plugin !== 'ca11back_contextledger' || !['egress','ingress'].includes(step.stage)) continue;
    for (const finding of step.findings || []) {
      if (typeof finding.category === 'string' && finding.category.startsWith(prefix))
        matches.push({ stage: step.stage, batch: finding.category.slice(prefix.length) });
    }
  }
  // A task may turn a form into JSON. Prefer its outgoing representation.
  const outgoing = matches.filter(m => m.stage === 'egress');
  const selected = outgoing.length ? outgoing : matches;
  if (selected.length === 1) Object.assign(plan, selected[0]);
  else if (selected.length) plan.batch = 'ambiguous';
  if (plan.stage === 'egress') plan.attempt = ctx.attempt;
  return plan;
}
function categoryAllowed(ctx, record) {
  const mode = ctx.config?.reportCategories;
  return mode === undefined || mode === 'all' || (mode === 'conversation' && conversationEntries.includes(entryCategory(ctx, record)));
}
export function report(ctx, record) {
  if (ctx.format === 'embedding') return;
  if (!shouldReport(ctx.config, record)) return;
  const entry = entryCategory(ctx, record);
  if (!categoryAllowed(ctx, record)) return;
  if (isCodexPrewarmReport({ entry, format: ctx.format }, record)) return;
  const send = (contentType, body) => utils.fetch({
    url: ctx.config.url,
    method: 'POST',
    headers: { 'Content-Type': contentType, Authorization: 'Bearer ' + ctx.config.token },
    body,
  });
  let phase = 'prepare', attempts = 0, rejectedStatus;
  try {
    const transfer = createTransfer(ctx, record, utils.uuid());
    let body = transfer.manifestBody;
    while (attempts < 4) {
      phase = 'upload';
      attempts++;
      const result = send('application/json', body);
      if (result.status !== 200 && result.status !== 202) {
        rejectedStatus = result.status;
        throw new Error('contextledger_upload_failed');
      }
      phase = 'ack';
      const state = typeof result.body === 'string' ? JSON.parse(result.body) : result.body;
      if (!object(state) || state.wire_version !== 3 || state.upload_id !== transfer.manifest.upload_id) throw new Error('contextledger_invalid_ack');
      if (state.state === 'complete') {
        if (result.status !== 200 || state.envelope_hash !== transfer.manifest.envelope_hash || state.missing_count !== 0) throw new Error('contextledger_invalid_ack');
        return;
      }
      if (result.status !== 202 || state.state !== 'partial' || !Array.isArray(state.missing) || state.missing.length === 0 || !Number.isInteger(state.missing_count) || state.missing_count < state.missing.length) throw new Error('contextledger_invalid_ack');
      if (attempts === 4) return; // The collector retains the explicit partial state.
      phase = 'prepare';
      body = objectBatch(transfer, state.missing);
    }
  } catch (error) {
    const diagnostic = JSON.stringify(reportFailure(phase, error, rejectedStatus));
    if (typeof console === 'object' && typeof console.log === 'function') {
      console.log('contextledger_report_failed ' + diagnostic);
    }
    if (attempts < 4) {
      try {
        send('application/vnd.contextledger.report-failure+json', diagnostic);
      } catch {
        // The diagnostic is best-effort. The gateway still sees the original failure.
      }
    }
    throw error;
  }
}
