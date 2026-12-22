import { expect, test } from 'bun:test';
import { QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { createDashboardQueryClient } from '../src/client/queries';
import { ConversationAttachments, InlineAttachments } from '../src/components/AttachmentGallery';
import { Attachments } from '../src/components/Attachments';

const original = {
  ordinal: 0,
  direction: 'input',
  origin: 'egress',
  mime: 'image/png',
  name: '',
  originalHash: 'a',
  storedHash: 'a',
  preview: 'image/png',
};
const copy = { ...original, ordinal: 1, storedHash: 'b', preview: 'image/webp' };

test('inline image labels distinguish gateway bytes and archived copies from later evidence', () => {
  const client = createDashboardQueryClient();
  const key = ['inline-attachments', '1:input:0'];
  const render = () =>
    renderToStaticMarkup(
      <QueryClientProvider client={client}>
        <InlineAttachments messageId="1:input:0" label="图片" />
      </QueryClientProvider>,
    );
  client.setQueryData(key, { recordId: 1, items: [original, copy] });
  const html = render();
  expect(html).toContain('随这条消息由网关发出');
  expect(html).toContain('出站原件');
  expect(html).toContain('不等于用户上传的原图');
  expect(html).toContain('审计副本（WebP 压缩）');
  expect(html).toContain('CL 不修改发给模型的内容');
  client.setQueryData(key, {
    recordId: 7,
    items: [copy],
    laterTurn: 5,
    laterRequestKind: 'compaction',
  });
  const later = render();
  expect(later).toContain('（上下文压缩）携带的图片，无法确认与最初发送的一致');
  expect(later).toContain('/api/attachments/7/1?thumb');
  expect(later).not.toContain('随这条消息由网关发出');
});

test('gallery and request details label compaction-only evidence, model outputs and form uploads', () => {
  const client = createDashboardQueryClient();
  const items = [
    original,
    { ...copy, direction: 'output', origin: 'inline' },
    { ...original, ordinal: 2, origin: 'ingress', mime: 'text/plain', preview: undefined },
  ];
  const entries = items.map((item, i) => ({
    item,
    recordId: 7,
    turn: 5,
    count: i ? 1 : 0,
    compactions: i ? 0 : 1,
    compaction: !i,
  }));
  client.setQueryData(['conversation-attachments', 1, undefined], {
    pages: [{ entries, next: null }],
    pageParams: [0],
  });
  client.setQueryData(['attachments', 7], { items });
  for (const component of [
    <ConversationAttachments key="gallery" id={1} />,
    <Attachments key="request" recordId={7} />,
  ]) {
    const html = renderToStaticMarkup(
      <QueryClientProvider client={client}>{component}</QueryClientProvider>,
    );
    expect(html).toContain('模型输出 · 审计副本（WebP 压缩）');
    expect(html.match(/出站原件/g)).toHaveLength(1);
    expect(html).not.toContain('0 个请求');
    if (component.key === 'gallery') expect(html).toContain('仅见于请求 5（上下文压缩）');
  }
});
