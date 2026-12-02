import { object } from '../../contracts';
import { isCodexEnvironment } from './codex-environment';
import type { CodexContextPart } from './types';

const userKinds = new Map([
  ['environments.environment_context', { kind: 'environment_context', label: '环境上下文' }],
  ['agents_md.instructions', { kind: 'agents_md', label: 'AGENTS.md' }],
]);

const developerKinds = new Map([
  [
    'additional_content.codex_apps_client_time_context',
    { kind: 'client_time', label: '客户端时间' },
  ],
  ['model.base_instructions', { kind: 'model.base_instructions', label: '模型基础指令' }],
  ['model.instructions', { kind: 'model.instructions', label: '模型指令' }],
  [
    'generic.developer_instructions',
    { kind: 'generic.developer_instructions', label: '开发者指令' },
  ],
  ['memories.instructions', { kind: 'memories.instructions', label: '记忆指令' }],
  ['host_skills.instructions', { kind: 'host_skills.instructions', label: '技能指令' }],
  ['permissions.instructions', { kind: 'permissions.instructions', label: '权限指令' }],
  [
    'collaboration_mode.instructions',
    { kind: 'collaboration_mode.instructions', label: '协作模式指令' },
  ],
  ['tools.deferred_namespaces', { kind: 'tools.deferred_namespaces', label: '延迟加载的工具' }],
  ['tools.incremental_update', { kind: 'tools.incremental_update', label: '工具更新' }],
  [
    'multi_agent.role_instructions',
    { kind: 'multi_agent.role_instructions', label: '多代理角色指令' },
  ],
  [
    'multi_agent.mode_instructions',
    { kind: 'multi_agent.mode_instructions', label: '多代理模式指令' },
  ],
]);
const codexTurnAbortedKind = 'generic.turn_aborted';

export function isCodexTurnAborted(value: unknown): boolean {
  const item = object(value);
  const kinds = object(item.internal_chat_message_metadata_passthrough).content_item_kinds;
  return (
    item.type === 'message' &&
    item.role === 'developer' &&
    Array.isArray(item.content) &&
    item.content.length === 1 &&
    object(item.content[0]).type === 'input_text' &&
    typeof object(item.content[0]).text === 'string' &&
    Array.isArray(kinds) &&
    kinds.length === 1 &&
    kinds[0] === codexTurnAbortedKind
  );
}

export function isCodexPromptContext(part: CodexContextPart): boolean {
  return (
    part.kind === 'environment_context' || part.kind === 'client_time' || part.kind === 'agents_md'
  );
}

/** Metadata is positional. Unknown, malformed and misaligned content stays in its source role. */
export function codexContextParts(value: unknown): CodexContextPart[] {
  const item = object(value);
  if ((item.type !== undefined && item.type !== 'message') || !Array.isArray(item.content))
    return [];
  const allowlist =
    item.role === 'user' ? userKinds : item.role === 'developer' ? developerKinds : undefined;
  if (!allowlist) return [];
  const kinds = object(item.internal_chat_message_metadata_passthrough).content_item_kinds;
  if (kinds === undefined) {
    const { text } = object(item.content[0]);
    const environment = userKinds.get('environments.environment_context')!;
    return typeof text === 'string' && isCodexEnvironment(item)
      ? [{ ...environment, partIndex: 0, text }]
      : [];
  }
  if (!Array.isArray(kinds) || kinds.length !== item.content.length) return [];
  return item.content.flatMap((value, partIndex) => {
    const part = object(value);
    const context = allowlist.get(kinds[partIndex]);
    return context &&
      part.type === 'input_text' &&
      typeof part.text === 'string' &&
      part.text.trim()
      ? [{ ...context, partIndex, text: part.text }]
      : [];
  });
}
