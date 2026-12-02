import { object } from '../../contracts';

const open = '<environment_context>';
const close = '</environment_context>';
const kind = 'environments.environment_context';
const environmentElement =
  /^(?:cwd|shell|shell_version|current_date(?:_utc)?|timezone|network|filesystem|approval_policy|sandbox_mode|environments|subagents)$/;

function hasEnvironmentFields(body: string): boolean {
  const tags = /<(\/?)([a-z][a-z0-9_]*)(?:\s+[a-z_]+="[^"<>]*")*\s*(\/?)>/g;
  const stack: string[] = [];
  let end = 0;
  for (const tag of body.matchAll(tags)) {
    const [, closing, name, empty] = tag;
    const text = body.slice(end, tag.index);
    if (text.includes('<') || (!stack.length && text.trim())) return false;
    if (closing) {
      if (empty || stack.pop() !== name) return false;
    } else {
      if (!stack.length && !environmentElement.test(name!)) return false;
      if (!empty) stack.push(name!);
    }
    end = tag.index + tag[0].length;
  }
  return end > 0 && stack.length === 0 && !body.slice(end).trim();
}

/** Untagged Codex captures require a complete standalone environment wrapper. */
export function isCodexEnvironment(value: unknown): boolean {
  const item = object(value);
  if (
    item.role !== 'user' ||
    (item.type !== undefined && item.type !== 'message') ||
    !Array.isArray(item.content) ||
    item.content.length !== 1
  )
    return false;
  const part = object(item.content[0]);
  if (part.type !== 'input_text' || typeof part.text !== 'string') return false;
  const text = part.text.trim();
  if (!text.startsWith(open) || !text.endsWith(close)) return false;
  const body = text.slice(open.length, -close.length).trim();
  if (body.includes(open) || body.includes(close)) return false;
  const kinds = object(item.internal_chat_message_metadata_passthrough).content_item_kinds;
  if (kinds !== undefined) return Array.isArray(kinds) && kinds.length === 1 && kinds[0] === kind;
  return hasEnvironmentFields(body);
}
