import { expect, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { GatewayAuditPanel } from '../src/components/GatewayAuditPanel';
import {
  ArchivedGatewayFacts,
  GatewayEvent,
  GatewayLogDetails,
} from '../src/components/GatewayLogDetails';
import type { GatewayArchivedDiagnostics } from '../src/gateway-contracts';
import { archivedGatewayDiagnostics } from '../src/server/gateway-archive';

test('closed gateway disclosures render without mounting their query consumers', () => {
  // A mounted query consumer would require a QueryClientProvider, even during SSR.
  const detail = renderToStaticMarkup(<GatewayLogDetails recordId={23} />);
  const audit = renderToStaticMarkup(<GatewayAuditPanel />);
  expect(detail).toBe('<details class="gateway-log"><summary>网关日志</summary></details>');
  expect(audit).toBe(
    '<details class="overview-card gateway-audit"><summary>网关归档对账</summary></details>',
  );
});

test('gateway log shows retry channels in their original order, including repeated attempts', () => {
  const markup = renderToStaticMarkup(
    <GatewayEvent
      event={{
        type: 5,
        createdAt: 1_790_000_000,
        quota: null,
        model: '<model>',
        channelId: 7,
        channelName: null,
        durationSeconds: null,
        promptTokens: null,
        completionTokens: null,
        diagnostic: { otherMalformed: false, channelAttempts: [8, 8, 7] },
      }}
    />,
  );
  expect(markup).toContain('<strong>错误日志</strong>');
  expect(markup).toContain('<dt>渠道尝试顺序</dt><dd>#8 → #8 → #7</dd>');
  expect(markup).toContain('&lt;model&gt;');
  expect(markup).toContain('插件处理诊断不可用');
});

test('gateway log shows the bounded plugin summary and protocol path', () => {
  const markup = renderToStaticMarkup(
    <GatewayEvent
      event={{
        type: 2,
        createdAt: 1_790_000_000,
        quota: 1,
        model: null,
        channelId: null,
        channelName: null,
        durationSeconds: null,
        promptTokens: null,
        completionTokens: null,
        diagnostic: {
          otherMalformed: false,
          requestPath: '/v1/responses',
          requestPlugins: {
            steps: [{ plugin: 'fixture', stage: 'outbound', action: 'continue', effects: 2 }],
            truncated: true,
          },
        },
      }}
    />,
  );
  expect(markup).toContain('<dt>请求路径</dt><dd>/v1/responses</dd>');
  expect(markup).toContain('fixture · 发往上游 · 继续 · 2 项操作');
  expect(markup).toContain('仅显示部分插件处理步骤');
});

test('archived gateway facts keep useful local diagnostics and omit sensitive plugin values', () => {
  const context = { path: '/v1/responses', attempt: 0 };
  const response = { contentType: 'text/event-stream; boundary=private', bytes: 0 };
  const legacy = archivedGatewayDiagnostics({
    context,
    report: {
      response,
      requestPlugins: [{ plugin: 'fixture', stage: 'outbound', changes: [{ value: 'private' }] }],
    },
  });
  const current = archivedGatewayDiagnostics({
    context,
    capture: {
      request_plugins: {
        steps: [{ plugin: 'fixture', stage: 'outbound', changes: 1, value: 'private' }],
        truncated: false,
      },
    },
    report: { response },
  });
  const expected: GatewayArchivedDiagnostics = {
    requestPath: '/v1/responses',
    attempt: 0,
    responseContentType: 'text/event-stream',
    responseBytes: 0,
    requestPlugins: {
      steps: [{ plugin: 'fixture', stage: 'outbound', changes: 1 }],
      truncated: false,
    },
  };
  expect(legacy).toEqual(expected);
  expect(current).toEqual(expected);
  if (!current) throw new Error('Missing archived gateway facts');
  const markup = renderToStaticMarkup(<ArchivedGatewayFacts archive={current} />);
  expect(markup).toContain('归档诊断');
  expect(markup).toContain('<dt>尝试编号</dt><dd>0</dd>');
  expect(markup).toContain('fixture · 发往上游 · 1 处修改');
  expect(markup).not.toContain('private');
});
