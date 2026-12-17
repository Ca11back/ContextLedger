import { count } from '../client/format';
import type { RequestThinking } from '../conversation-contracts';

const modes = {
  adaptive: 'Adaptive',
  enabled: '已启用',
  disabled: '已关闭',
  between_tools: 'Between tools',
};

export function thinkingLabel(settings?: RequestThinking) {
  if (!settings) return '';
  const { effort, mode, budget } = settings;
  const parts = [];
  if (mode) parts.push(modes[mode]);
  if (effort)
    parts.push(effort === 'xhigh' ? 'XHigh' : effort.charAt(0).toUpperCase() + effort.slice(1));
  if (budget !== undefined) parts.push(budget === -1 ? '动态预算' : `预算 ${count(budget)} Token`);
  return parts.join(' · ');
}

export function RequestModel({ model, thinking }: { model?: string; thinking?: RequestThinking }) {
  const name = model || '未知模型';
  const setting = thinkingLabel(thinking);
  return (
    <span className="request-model" title={`请求模型 ${name} · 思考配置 ${setting || '未记录'}`}>
      <bdi>{name}</bdi>
      {setting && <span> · {setting}</span>}
    </span>
  );
}
