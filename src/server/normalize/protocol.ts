import { type Envelope, object } from '../../contracts';
import { type CapturedEvent, string } from './common';

export const chatFormats = new Set(['openai', 'claude', 'openai_responses', 'gemini']);

// Chat and Messages share the messages array. Only use top-level wire markers,
// never arbitrary nested content, client metadata, model names or prompt text.
function responseFormat(data: Record<string, unknown>, event = '') {
  let format = Array.isArray(data.choices) ? 'openai' : '';
  if (Array.isArray(data.candidates)) format = format ? 'unknown' : 'gemini';
  if (Array.isArray(data.output) || event.startsWith('response.'))
    format = format ? 'unknown' : 'openai_responses';
  if (
    (Array.isArray(data.content) && (data.type === 'message' || 'stop_reason' in data)) ||
    event.startsWith('message_') ||
    event.startsWith('content_block_')
  )
    format = format ? 'unknown' : 'claude';
  return format;
}

/** The gateway's last upstream format is not necessarily the archived body's protocol. */
export function bodyProtocol(envelope: Envelope, events: CapturedEvent[]): string {
  const { entry, format } = envelope.context;
  const declared = string(entry ?? format);
  if (declared === 'other' || !declared) return 'unknown';
  const compact = declared === 'openai_responses_compaction';
  const family = compact ? 'openai_responses' : declared;
  if (!chatFormats.has(family)) return declared;

  const body = object(object(envelope.report.request).body);
  const response = object(envelope.report.response);
  const messages = Array.isArray(body.messages);
  const responses = Array.isArray(body.input) || typeof body.input === 'string';
  const gemini = Array.isArray(body.contents);
  if (Number(messages) + Number(responses) + Number(gemini) > 1) return 'unknown';

  let reply = responseFormat(object(response.body));
  for (const { type, data } of events) {
    const marker = responseFormat(data, type);
    if (marker && reply && marker !== reply) return 'unknown';
    reply ||= marker;
  }

  // For pre-entry archives require compatible evidence on both sides before
  // overriding a known label. In particular a lone "input" can be moderation.
  const matches = (candidate: string) => {
    if (messages) return candidate === 'openai' || candidate === 'claude';
    if (gemini) return candidate === 'gemini';
    if (responses) return candidate === 'openai_responses';
    return true;
  };
  if (reply && !matches(reply)) return 'unknown';
  if (!compact && entry === undefined && reply && (messages || responses || gemini)) return reply;
  if (!matches(family) || (reply && reply !== family)) return 'unknown';
  return declared;
}
