import { datePresets, dateRangeLabel, matchesDatePreset } from './dates';
import type { AppSearch } from './search';

export const conversationKinds = [
  { value: 'main', label: '主会话' },
  { value: 'subagent', label: '子代理' },
  { value: 'background', label: '后台任务' },
] as const;

export const metadataFilterFields = [
  { key: 'user', label: '用户' },
  { key: 'token', label: 'Key' },
  { key: 'model', label: '模型' },
] as const;

export const costSortLabel = '费用从高到低';

type AppliedFilter = {
  key: string;
  label: string;
  detail?: string;
  remove: Partial<AppSearch>;
};

export function appliedConversationFilters(search: AppSearch, now = new Date()) {
  const filters: AppliedFilter[] = [];
  if (search.from !== undefined || search.to !== undefined) {
    const preset = datePresets.find(({ days }) => matchesDatePreset(search, days, now));
    const bounds = dateRangeLabel(search);
    filters.push({
      key: 'date',
      label: preset?.label ?? `日期：${bounds}`,
      detail: preset ? bounds : undefined,
      remove: { from: undefined, to: undefined },
    });
  }
  const kind = conversationKinds.find(({ value }) => value === search.kind);
  if (kind) filters.push({ key: 'kind', label: kind.label, remove: { kind: undefined } });
  for (const { key, label } of [
    ...metadataFilterFields,
    { key: 'title', label: '标题' } as const,
  ]) {
    if (search[key]) {
      filters.push({
        key,
        label: `${label}：${search[key]}`,
        remove: { [key]: undefined },
      });
    }
  }
  if (search.sort === 'cost') {
    filters.push({ key: 'sort', label: costSortLabel, remove: { sort: undefined } });
  }
  return filters;
}
