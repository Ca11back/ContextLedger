import { expect, test } from 'bun:test';
import { QueryClientProvider } from '@tanstack/react-query';
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterContextProvider,
} from '@tanstack/react-router';
import { renderToStaticMarkup } from 'react-dom/server';
import type { ArchivedCost } from '../src/archived-cost-contracts';
import {
  cacheHit,
  charge,
  cost,
  exactTokens,
  formatTokens,
  hitRate,
  usd,
} from '../src/client/format';
import {
  conversationsQuery,
  createDashboardQueryClient,
  interactionRequestsQuery,
  interactionStepsQuery,
  recordViewQuery,
  requestQuery,
  requestsQuery,
} from '../src/client/queries';
import { type AppSearch, appSearchSchema } from '../src/client/search';
import type { MessageView } from '../src/client/transcript';
import { SearchSelection } from '../src/components/BodySearch';
import { CaughtError } from '../src/components/Feedback';
import { InteractionCard } from '../src/components/InteractionReader';
import { InteractionRequests } from '../src/components/InteractionRequests';
import { ConversationList, RequestList } from '../src/components/Lists';
import { Message } from '../src/components/Message';
import { MessageMarkdown } from '../src/components/MessageMarkdown';
import { RawDrawer } from '../src/components/RawDrawer';
import {
  ConversationHeader,
  JumpControls,
  RequestReader,
  SEARCH_OUTPUT_PATH,
} from '../src/components/Reader';
import { TurnBlock } from '../src/components/RequestStep';
import { TopBar } from '../src/components/TopBar';
import type {
  ConversationDetail,
  ConversationRow,
  InteractionMessage,
  InteractionSummary,
  RequestRow,
  TurnSummary,
} from '../src/conversation-contracts';
import type { RecordView } from '../src/view-contracts';
import { WithRouter } from './support/router';

function render(message: MessageView) {
  const client = createDashboardQueryClient();
  try {
    return renderToStaticMarkup(
      <QueryClientProvider client={client}>
        <Message message={message} />
      </QueryClientProvider>,
    );
  } finally {
    client.clear();
  }
}

const base = {
  messageId: 'm',
  turnIndex: 1,
  side: 'input' as const,
  partCount: 1,
};

test('narrative messages keep raw HTML visible as text without mounting its elements', () => {
  const html = render({
    ...base,
    kind: 'user',
    parts: [
      {
        partIndex: 0,
        partKind: 'text',
        partTotal: 60,
        text: '<script>alert(1)</script><img src="https://private.example/x">',
        continuation: null,
      },
    ],
  });
  expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
  expect(html).not.toContain('<script>');
  expect(html).not.toContain('<img');
  expect(html).not.toContain('href=');
});

test('Markdown renders a semantic table and preserves code indentation and line breaks', () => {
  const text = [
    '## 检查结果',
    '',
    '| 类型 | 数量 |',
    '| --- | ---: |',
    '| `cache` | 2 |',
    '',
    '```txt',
    '  first',
    '\tsecond  ',
    '```',
  ].join('\n');
  const html = renderToStaticMarkup(<MessageMarkdown text={text} source={false} />);
  expect(html).toContain('<h2>检查结果</h2>');
  expect(html).toContain('tabindex="0" aria-label="表格"><table>');
  expect(html).toContain('<thead><tr><th scope="col">类型</th>');
  expect(html).toContain('<tbody><tr><td><code>cache</code></td><td style="text-align:right">2');
  expect(html).toContain('<pre><code>  first\n\tsecond  \n</code></pre>');
  expect(renderToStaticMarkup(<MessageMarkdown text={text} source />)).toBe(
    `<div class="text markdown-source">${text}</div>`,
  );
});

test('Markdown permits only explicit HTTP(S) links and renders image labels without resources', () => {
  const text = [
    '[公开](https://public.example/log?q=1&limit=10) [HTTP](http://public.example/)',
    '[本机](/api/requests) [相对](../next) [默认协议](//private.example/)',
    '[邮件](mailto:admin@example.net) [执行](javascript:alert%281%29)',
    '[数据](data:text/plain,abc) [文件](file:///private) [错误](https:///public.example/)',
    '![证据图](https://media.example/track)',
    '<img src="https://media.example/raw" onerror="alert(1)"><script>alert(2)</script>',
  ].join('\n\n');
  const html = renderToStaticMarkup(<MessageMarkdown text={text} source={false} />);
  expect(html.match(/<a\b/g)).toHaveLength(2);
  expect(html).toContain('href="https://public.example/log?q=1&amp;limit=10"');
  expect(html).toContain('href="http://public.example/"');
  expect(html).toContain('target="_blank" rel="noopener noreferrer"');
  expect(html).toContain('图片 · 证据图');
  expect(html).toContain('&lt;img src=&quot;https://media.example/raw&quot;');
  expect(html).toContain('&lt;script&gt;alert(2)&lt;/script&gt;');
  expect(html).not.toMatch(/<(?:img|script|iframe|svg|link)\b/);
  expect(html).not.toContain('media.example/track');
});

test('a sparse table beyond the rendering budget falls back to intact source', () => {
  const text = `|${' x |'.repeat(128)}\n|${' --- |'.repeat(128)}\n${'row\n'.repeat(128)}`;
  const html = renderToStaticMarkup(<MessageMarkdown text={text} source={false} />);
  expect(html).not.toContain('<table>');
  expect(html).toContain(`<div class="text markdown-source">${text}</div>`);
});

test('the process groups narrative parts under one source toggle and leaves evidence literal', () => {
  const text = '**标记**';
  const part = {
    partIndex: 0,
    partKind: 'text' as const,
    partTotal: text.length,
    text,
    continuation: null,
  };
  const json = { ...part, partIndex: 3, partKind: 'json' as const, text: '{"body":"**字面**"}' };
  const html = render({
    ...base,
    kind: 'assistant',
    phase: 'commentary',
    parts: [part, { ...part, partIndex: 1 }, json],
  });
  expect(html).toContain('过程说明');
  expect(html.match(/aria-pressed="false">原文<\/button>/g)).toHaveLength(1);
  expect(html.match(/<strong>标记<\/strong>/g)).toHaveLength(2);
  expect(html).toContain('**字面**');
  expect(html).not.toContain('<strong>字面</strong>');
  for (const kind of ['tool_call', 'tool_result', 'reasoning', 'system', 'context'] as const) {
    const evidence = render({ ...base, kind, parts: [part] });
    expect(evidence).not.toContain('aria-pressed');
    expect(evidence).not.toContain('<strong>');
  }
});

test('tool results are folded to three lines and masked media is a label only', () => {
  const lines = Array.from({ length: 10 }, (_, index) => `line ${index}`).join('\n');
  const tool = render({
    ...base,
    kind: 'tool_result',
    name: '<b>shell</b>',
    parts: [
      { partIndex: 0, partKind: 'text', partTotal: lines.length, text: lines, continuation: null },
    ],
  });
  expect(tool).toContain('line 2');
  expect(tool).not.toContain('line 3');
  expect(tool).toContain('共 10 行');
  expect(tool).toContain('&lt;b&gt;shell&lt;/b&gt;');
  const media = render({
    ...base,
    kind: 'media',
    partCount: 0,
    media: { label: 'image/png · <img src=x>' },
    parts: [],
  });
  expect(media).toContain('已由网关遮罩');
  expect(media).toContain('&lt;img src=x&gt;');
  expect(media).not.toContain('<img');
});

test('a long part offers continuation with loaded and total size', () => {
  const html = render({
    ...base,
    kind: 'assistant',
    parts: [
      {
        partIndex: 0,
        partKind: 'text',
        partTotal: 20000,
        text: 'a'.repeat(8192),
        continuation: 'next',
      },
    ],
  });
  expect(html).toContain('继续载入（已显示 8,192 / 20,000 字）');
});

test('superseded attempts are dimmed with a retry note and retries are labelled', () => {
  const turn = (turnIndex: number, extra: Partial<TurnSummary>): TurnSummary => ({
    turnIndex,
    cacheReadTokens: null,
    cacheWriteTokens: null,
    inputTotalTokens: null,
    chargeUsd: null,
    recordId: turnIndex,
    requestId: `req-${turnIndex}`,
    receivedAt: 0,
    model: 'm',
    inputTokens: null,
    outputTokens: null,
    charge: null,
    durationMs: null,
    failed: false,
    truncated: false,
    linkRule: 'prefix',
    contextReset: null,
    media: false,
    ...extra,
  });
  // Anchored, so the folded attempts start expanded and show their notes.
  const renderTurn = (summary: TurnSummary) => {
    const client = createDashboardQueryClient();
    try {
      return renderToStaticMarkup(
        <QueryClientProvider client={client}>
          <TurnBlock
            view={{ turn: summary, reset: null, messages: [] }}
            anchored
            openRaw={() => {}}
            spurs={[]}
            search={{}}
          />
        </QueryClientProvider>,
      );
    } finally {
      client.clear();
    }
  };
  const failed = renderTurn(turn(1, { failed: true, superseded: true }));
  expect(failed).toContain('anchored superseded');
  expect(failed).toContain('这次请求失败，');
  expect(failed).toContain('客户端在后面用同样的内容重试了');
  expect(failed).not.toContain('记录里没有回复内容');
  const complete = renderTurn(turn(2, { superseded: true }));
  expect(complete).not.toContain('没有完整采集');
  expect(complete).toContain('客户端在后面用同样的内容重试了');
  const retry = renderTurn(turn(3, { retryOf: 1 }));
  expect(retry).toContain('重试请求步骤 1');
  expect(retry).not.toContain('superseded');
});

test('a message header whose content never arrived says so once the stream has ended', () => {
  const header = { ...base, kind: 'assistant' as const, partCount: 1, parts: [] };
  const ended = render(header);
  expect(ended).toContain('这段内容没有返回，可查看原始数据');
  expect(ended).not.toContain('正在载入…');
  const client = createDashboardQueryClient();
  try {
    const pending = renderToStaticMarkup(
      <QueryClientProvider client={client}>
        <Message message={header} pending />
      </QueryClientProvider>,
    );
    expect(pending).not.toContain('正在载入…');
    expect(pending).not.toContain('这段内容没有返回');
  } finally {
    client.clear();
  }
});

test('only the last header at a manual page boundary can still receive content', () => {
  const summary: TurnSummary = {
    turnIndex: 1,
    cacheReadTokens: null,
    cacheWriteTokens: null,
    inputTotalTokens: null,
    chargeUsd: null,
    recordId: 1,
    requestId: 'req-1',
    receivedAt: 0,
    model: 'm',
    inputTokens: null,
    outputTokens: null,
    charge: null,
    durationMs: null,
    failed: false,
    truncated: false,
    linkRule: null,
    contextReset: null,
    media: false,
  };
  const messages: MessageView[] = [
    { ...base, messageId: 'a', kind: 'user', parts: [] },
    { ...base, messageId: 'b', kind: 'tool_call', name: 'exec', side: 'output', parts: [] },
  ];
  const renderTurn = (streamOpen: boolean) => {
    const client = createDashboardQueryClient();
    try {
      return renderToStaticMarkup(
        <QueryClientProvider client={client}>
          <TurnBlock
            view={{ turn: summary, reset: null, messages }}
            anchored={false}
            openRaw={() => {}}
            spurs={[]}
            search={{}}
            streamOpen={streamOpen}
          />
        </QueryClientProvider>,
      );
    } finally {
      client.clear();
    }
  };
  const open = renderTurn(true);
  expect(open.split('这段内容没有返回').length - 1).toBe(1);
  expect(open).toContain('调用工具 · exec');
  expect(open).not.toContain('正在载入…');
  const ended = renderTurn(false);
  expect(ended.split('这段内容没有返回').length - 1).toBe(2);
  expect(ended).not.toContain('正在载入…');
});

function summaryOf(extra: Partial<TurnSummary>): TurnSummary {
  return {
    turnIndex: 6,
    cacheReadTokens: null,
    cacheWriteTokens: null,
    inputTotalTokens: null,
    chargeUsd: null,
    recordId: 24,
    requestId: 'req-6',
    receivedAt: 0,
    model: 'm',
    inputTokens: 26,
    outputTokens: 10,
    charge: null,
    durationMs: null,
    failed: false,
    truncated: false,
    linkRule: 'prefix',
    contextReset: null,
    media: false,
    ...extra,
  };
}

function renderTurnView(
  summary: TurnSummary,
  messages: MessageView[],
  anchored = false,
  process = false,
) {
  const client = createDashboardQueryClient();
  try {
    return renderToStaticMarkup(
      <QueryClientProvider client={client}>
        <WithRouter>
          <TurnBlock
            view={{ turn: summary, reset: null, messages }}
            anchored={anchored}
            openRaw={() => {}}
            spurs={[{ id: 9, title: 'branch' }]}
            search={{ user: 'alice' }}
            process={process}
          />
        </WithRouter>
      </QueryClientProvider>,
    );
  } finally {
    client.clear();
  }
}

test('empty partial steps and truncated tool input show distinct diagnostics', () => {
  const empty = renderTurnView(summaryOf({ partial: true, memory: true }), [], false, true);
  expect(empty).toContain('记忆任务');
  expect(empty).toContain('回复不完整');
  expect(empty).toContain('流中断');
  expect(empty).not.toContain('请求失败');
  expect(empty).not.toContain('采集截断');
  const truncated = renderTurnView(
    summaryOf({ truncated: true }),
    [
      {
        ...base,
        side: 'output',
        kind: 'tool_call',
        name: 'patch',
        partial: true,
        parts: [
          { partIndex: 0, partKind: 'text', partTotal: 5, text: 'input', continuation: null },
        ],
      },
    ],
    false,
    true,
  );
  expect(truncated).toContain('工具调用记录不完整');
  expect(truncated).toContain('input');
  expect(truncated).toContain('采集截断');
  expect(truncated).not.toContain('流中断');
});

const reply: MessageView = {
  ...base,
  messageId: 'reply',
  kind: 'assistant',
  side: 'output',
  parts: [
    { partIndex: 0, partKind: 'text', partTotal: 14, text: 'partial answer', continuation: null },
  ],
};

test('error turns are one line by default and open expanded when anchored', () => {
  const summary = summaryOf({ failed: true, durationMs: 901_600 });
  const folded = renderTurnView(summary, [reply]);
  expect(folded).toContain('turn collapsed');
  expect(folded).toContain('>请求失败</span>');
  expect(folded).toContain('<details class="turn-details"><summary>请求详情</summary>');
  expect(folded).toContain('<dt>耗时</dt><dd>901.6 s</dd>');
  expect(folded).not.toContain('分钟后中断');
  expect(folded).toContain('aria-expanded="false"');
  expect(folded).toContain('>展开<');
  expect(folded).toContain('原始数据');
  expect(folded).not.toContain('partial answer');
  expect(folded).toContain('会话 #9');
  const anchored = renderTurnView(summary, [reply], true);
  expect(anchored).not.toContain('collapsed');
  expect(anchored).toContain('partial answer');
  expect(anchored).toContain('>收起<');
  const quick = renderTurnView(summaryOf({ failed: true, durationMs: 3_000 }), []);
  expect(quick).toContain('>请求失败</span>');
});

test('gateway logs are available on folded and anchored execution steps and start closed', () => {
  const summary = summaryOf({ failed: true });
  const folded = renderTurnView(summary, [reply], false, true);
  const anchored = renderTurnView(summary, [reply], true, true);
  const regular = renderTurnView(summary, [reply], true);
  const closedLog = '<details class="gateway-log"><summary>网关日志</summary></details>';

  expect(folded).toContain('turn collapsed');
  expect(folded).not.toContain('turn-content');
  expect(anchored).toContain('turn anchored');
  expect(anchored).toContain(`${closedLog}<div class="turn-content"`);
  for (const processStep of [folded, anchored]) {
    expect(processStep).toContain(`原始数据</button></div>${closedLog}`);
    expect(processStep).not.toContain('请求详情');
  }
  expect(regular).toContain('<summary>请求详情</summary>');
  expect(regular).toContain(`</dl>${closedLog}</details>`);
  for (const step of [folded, anchored, regular]) {
    expect(step.match(/class="gateway-log"/g)).toHaveLength(1);
  }
});

test('superseded turns are folded to their head', () => {
  const html = renderTurnView(summaryOf({ superseded: true }), [reply]);
  expect(html).toContain('turn superseded collapsed');
  expect(html).toContain('已被重试取代');
  expect(html).not.toContain('partial answer');
  expect(html).not.toContain('客户端在后面用同样的内容重试了');
  const complete = renderTurnView(summaryOf({}), [reply]);
  expect(complete).not.toContain('collapsed');
  expect(complete).not.toContain('aria-expanded');
  expect(complete).toContain('partial answer');
});

test('consecutive empty reasoning merges into one line; reasoning with text is unchanged', () => {
  const empty = (index: number): MessageView => ({
    ...base,
    messageId: `r${index}`,
    kind: 'reasoning',
    side: 'output',
    partCount: index % 2 ? 0 : 1,
    parts:
      index % 2
        ? []
        : [{ partIndex: 0, partKind: 'text', partTotal: 2, text: ' \n', continuation: null }],
  });
  const runs = Array.from({ length: 16 }, (_, index) => empty(index));
  const thought: MessageView = {
    ...base,
    messageId: 'thought',
    kind: 'reasoning',
    side: 'output',
    parts: [
      { partIndex: 0, partKind: 'text', partTotal: 12, text: 'Check config', continuation: null },
    ],
  };
  const html = renderTurnView(summaryOf({}), [...runs, thought, empty(99), reply]);
  expect(html.split('模型思考了').length - 1).toBe(2);
  expect(html).toContain('模型思考了 16 步（内容已加密，未记录）');
  expect(html).toContain('模型思考了 1 步（内容已加密，未记录）');
  expect(html).toContain('Check config');
  expect(html.split('思考摘要').length - 1).toBe(1);
  expect(html).toContain('partial answer');
});

test('a pending reasoning message is not counted as empty', () => {
  const pending: MessageView = {
    ...base,
    messageId: 'last',
    kind: 'reasoning',
    side: 'output',
    parts: [],
  };
  const client = createDashboardQueryClient();
  try {
    const html = renderToStaticMarkup(
      <QueryClientProvider client={client}>
        <TurnBlock
          view={{ turn: summaryOf({}), reset: null, messages: [pending] }}
          anchored={false}
          openRaw={() => {}}
          spurs={[]}
          search={{}}
          streamOpen
        />
      </QueryClientProvider>,
    );
    expect(html).not.toContain('模型思考了');
    expect(html).toContain('思考摘要');
    expect(html).not.toContain('正在载入…');
  } finally {
    client.clear();
  }
});

test('caught render errors show the error state with a retry', () => {
  const html = renderToStaticMarkup(
    <CaughtError title="阅读区出错了" error={new Error('<b>boom</b>')} reset={() => {}} />,
  );
  expect(html).toContain('role="alert"');
  expect(html).toContain('阅读区出错了');
  expect(html).toContain('&lt;b&gt;boom&lt;/b&gt;');
  expect(html).toContain('重试');
  expect(renderToStaticMarkup(<CaughtError error="plain" reset={() => {}} />)).toContain('plain');
});

test('raw drawer is a native dialog without hand-rolled modal semantics', () => {
  const client = createDashboardQueryClient();
  try {
    const html = renderToStaticMarkup(
      <QueryClientProvider client={client}>
        <RawDrawer recordId={1} title="第 1 轮的原始数据" close={() => {}} />
      </QueryClientProvider>,
    );
    expect(html).toStartWith('<dialog');
    expect(html).toContain('closedby="any"');
    expect(html).toMatch(/aria-labelledby="([^"]+)"[\s\S]*<h2 id="\1">第 1 轮的原始数据<\/h2>/);
    // showModal() supplies these; the server markup must not be open or claim them itself.
    expect(html).not.toMatch(/<dialog[^>]* open/);
    expect(html).not.toContain('role="dialog"');
    expect(html).not.toContain('aria-modal');
  } finally {
    client.clear();
  }
});

test('collapsed turns only point aria-controls at content that exists', () => {
  const summary = summaryOf({ failed: true });
  const folded = renderTurnView(summary, [reply]);
  expect(folded).toContain('aria-expanded="false"');
  expect(folded).not.toContain('aria-controls');
  const open = renderTurnView(summary, [reply], true);
  expect(open).toMatch(/aria-controls="([^"]+)"[\s\S]*class="turn-content" id="\1"/);
});

test('fork spurs are links that keep the current filters', () => {
  const html = renderTurnView(summaryOf({}), [reply]);
  expect(html).toContain('<a class="link" href="/?c=9&amp;user=alice">');
});

test('token counts truncate at two decimal places without crossing a unit boundary', () => {
  const cases = [
    [null, '未知'],
    [-1, '未知'],
    [1000.5, '未知'],
    [0, '0'],
    [999, '999'],
    [1000, '1000'],
    [1001, '1K'],
    [1019, '1.01K'],
    [1100, '1.1K'],
    [1130, '1.13K'],
    [999_999, '999.99K'],
    [1_000_000, '1M'],
    [1_239_999, '1.23M'],
    [999_999_999, '999.99M'],
    [1_000_000_000, '1B'],
    [1_019_999_999, '1.01B'],
    [9_007_199_249_999_999, '9007199.24B'],
    [9_007_199_250_000_000, '9007199.25B'],
    [Number.MAX_SAFE_INTEGER, '9007199.25B'],
    [Number.MAX_SAFE_INTEGER + 1, '未知'],
  ] as const;
  for (const [value, expected] of cases) expect(formatTokens(value)).toBe(expected);
  expect(exactTokens(Number.MAX_SAFE_INTEGER)).toBe('9007199254740991');
  expect(exactTokens(Number.MAX_SAFE_INTEGER + 1)).toBeUndefined();
});

test('cost and cache formatting never shows unknown values as zero', () => {
  expect(usd(0.12)).toBe('$0.12');
  expect(usd(0.5)).toBe('$0.50');
  expect(usd(0.000123)).toBe('$0.00012');
  expect(usd(1234.5)).toBe('$1,234.50');
  expect(usd(0)).toBe('$0.00');
  expect(usd(null)).toBe('费用未知');
  expect(usd(undefined)).toBe('费用未知');
  expect(charge(30000)).toBe('30,000 quota');
  expect(charge(null)).toBe('费用未知');
  // Known totals are complete: never qualified with "至少".
  expect(cost(12000, 0.024)).toBe('$0.024 · 12,000 quota');
  expect(cost(12000, null)).toBe('12,000 quota');
  expect(cost(null, 0.5)).toBe('$0.50');
  expect(cost(0, 0)).toBe('$0.00 · 0 quota');
  expect(cost(null, undefined)).toBeNull();
  expect(cacheHit(142000, 149000)).toBe('缓存命中 142K（95%）');
  expect(cacheHit(0, 1000)).toBe('缓存命中 0（0%）');
  expect(cacheHit(1, 1000)).toBe('缓存命中 1（<1%）');
  expect(cacheHit(5, null)).toBe('缓存命中 5');
  expect(cacheHit(5, 0)).toBe('缓存命中 5');
  expect(cacheHit(null, 1000)).toBeNull();
  expect(cacheHit(undefined, undefined)).toBeNull();
  expect(hitRate(null, 10)).toBeNull();
});

test('step headings expose both cost units or their missing state while the details retain cache data', () => {
  const known = renderTurnView(
    summaryOf({
      charge: 12000,
      chargeUsd: 0.024,
      cacheReadTokens: 142000,
      cacheWriteTokens: 1234,
      inputTotalTokens: 149000,
      inputTokens: 1_235_999,
      outputTokens: 1000,
    }),
    [reply],
  );
  expect(known.slice(0, known.indexOf('<details'))).toContain('>$0.024 · 12,000 quota</span>');
  const quotaOnly = renderTurnView(summaryOf({ charge: 500, chargeUsd: null }), [reply]);
  expect(quotaOnly).toContain('>500 quota · USD 未知</span>');
  expect(quotaOnly).not.toContain('$');
  const usdOnly = renderTurnView(summaryOf({ charge: null, chargeUsd: 0.5 }), [reply]);
  expect(usdOnly).toContain('>$0.50 · quota 未知</span>');
  expect(known).toContain('<dd title="1235999 → 1000 Token">1.23M → 1000 Token</dd>');
  expect(known).toContain('<span title="142000">缓存命中 142K（95%）</span>');
  expect(known).toContain('<span title="1234"> · 写入 1.23K Token</span>');
  expect(known).toContain('<span title="149000"> · 总输入 149K Token</span>');
  const unknown = renderTurnView(
    summaryOf({ charge: null, chargeUsd: null, cacheReadTokens: null, inputTotalTokens: null }),
    [reply],
  );
  expect(unknown).not.toContain('$');
  expect(unknown).not.toContain('缓存命中');
  expect(unknown).not.toContain('quota');
  expect(unknown.slice(0, unknown.indexOf('<details'))).toContain('>费用未知</span>');
  // Defaults: every statistic unknown.
  const legacy = renderTurnView(summaryOf({}), [reply]);
  expect(legacy).not.toContain('缓存命中');
});

function costFixture(quota: number | null, usd: number | null): ArchivedCost {
  const unit = (total: number | null) => ({
    total,
    knownCount: total === null ? 0 : 2,
    missingCount: total === null ? 2 : 0,
  });
  return { requestCount: 2, quota: unit(quota), usd: unit(usd) };
}

function rowOf(conversation: Partial<ConversationRow>): ConversationRow {
  return {
    id: 3,
    cacheReadTokens: null,
    cacheWriteTokens: null,
    inputTotalTokens: null,
    chargeUsd: null,
    title: 't',
    user: 'u',
    token: 'k',
    models: ['m'],
    modelCount: 1,
    ownTurns: 2,
    inheritedTurns: 0,
    firstAt: 0,
    lastAt: 0,
    inputTokens: 10,
    outputTokens: 5,
    charge: null,
    chargePartial: false,
    archivedCost: costFixture(conversation.charge ?? null, conversation.chargeUsd ?? null),
    hasError: false,
    forkedFrom: null,
    branchCount: 0,
    subagentOf: null,
    agentName: null,
    subagentKind: null,
    subagentCount: 0,
    searchCount: 0,
    ...conversation,
  };
}

function renderHeader(
  conversation: Partial<ConversationRow>,
  overrides: Partial<ConversationDetail> = {},
) {
  const row = rowOf(conversation);
  return renderToStaticMarkup(
    <WithRouter>
      <ConversationHeader
        detail={{
          conversation: row,
          forkedFrom: null,
          branchesPreview: [],
          branchCount: 0,
          subagentOf: null,
          subagentsPreview: [],
          subagentCount: 0,
          lastTurnIndex: 2,
          ...overrides,
        }}
        search={{ c: 3 }}
      />
    </WithRouter>,
  );
}

test('declared thread forks use conversation links without an inferred source step', () => {
  const source = renderHeader(
    {},
    {
      branchesPreview: [{ atTurn: null, id: 9, title: '客户端分支' }],
      branchCount: 1,
    },
  );
  expect(source).toContain('客户端声明的分支');
  expect(source).toContain('href="/?c=9"');
  expect(source).toContain('客户端分支');

  const child = renderHeader(
    {},
    {
      forkedFromThread: { id: 7, title: '源线程', removed: false },
    },
  );
  expect(child).toContain('href="/?c=7"');
  expect(child).toContain('源线程');
  expect(child).toContain('客户端声明');
  expect(child).not.toContain('请求步骤');

  const retainedChild = renderHeader(
    {},
    {
      forkedFromThread: { id: 7, title: null, removed: true },
    },
  );
  expect(retainedChild).toContain('来源会话已被容量清理删除');
  expect(retainedChild).not.toContain('href="/?c=7"');
});

test('conversation header shows the end date when the local calendar day changes', () => {
  const firstAt = new Date(2026, 10, 17, 13, 56, 24).getTime();
  const sameDay = new Date(2026, 10, 17, 21, 24, 55).getTime();
  const nextDay = new Date(2026, 10, 18, 11, 24, 55).getTime();

  expect(renderHeader({ firstAt, lastAt: sameDay })).toContain('2026/11/17 13:56:24 – 21:24:55');
  expect(renderHeader({ firstAt, lastAt: nextDay })).toContain(
    '2026/11/17 13:56:24 – 2026/11/18 11:24:55',
  );

  const beforeMidnight = new Date(2026, 11, 31, 23, 59, 59).getTime();
  const midnight = new Date(2027, 0, 1).getTime();
  expect(renderHeader({ firstAt: beforeMidnight, lastAt: midnight })).toContain(
    '2026/12/31 23:59:59 – 2027/1/1 00:00:00',
  );
});

test('conversation header totals cost, quota and cache with the gateway note', () => {
  const html = renderHeader({
    archivedCost: {
      ...costFixture(30000, 0.06),
      usd: { total: 0.06, knownCount: 1, missingCount: 1 },
    },
    inputTokens: 1_999_999,
    outputTokens: 1011,
    cacheReadTokens: 9000,
    cacheWriteTokens: 1234,
    inputTotalTokens: 10_000,
  });
  expect(html.slice(0, html.indexOf('<details'))).toContain(
    '<b>已知合计 $0.060 · 30,000 quota，USD 有 1 条费用未知</b>',
  );
  expect(html).toContain(
    '输入 <b title="1999999">1.99M</b> · 输出 <b title="1011">1.01K</b> Token',
  );
  expect(html).toContain(
    '缓存读取 <b title="9000">9K</b> · 写入 <b title="1234">1.23K</b> · 命中率 90%',
  );
  expect(html).toContain('仅汇总本会话已收录请求的费用');
  const complete = renderHeader({ charge: 30000, chargeUsd: 0.06 });
  expect(complete).not.toContain('费用未知');
  const quotaOnly = renderHeader({ charge: 30000, chargeUsd: null, chargePartial: true });
  expect(quotaOnly).toContain('<b>已知合计 30,000 quota，USD 有 2 条费用未知</b>');
  expect(quotaOnly).not.toContain('$');
  const unknown = renderHeader({ chargePartial: true });
  expect(unknown).toContain('<b>费用未知</b>');
  expect(unknown).not.toContain('quota');
  expect(unknown).not.toContain('$');
  expect(unknown).not.toContain('缓存读取');
  const noTotal = renderHeader({ cacheReadTokens: 0, cacheWriteTokens: null, inputTotalTokens: 0 });
  expect(noTotal).toContain('缓存读取 <b title="0">0</b> · 写入 <b>未知</b>');
  expect(noTotal).not.toContain('命中率');
});

function renderConversationList(search: AppSearch, rows: ConversationRow[]) {
  const client = createDashboardQueryClient();
  client.setQueryData(conversationsQuery(search).queryKey, {
    rows,
    cursor: null,
  });
  try {
    return renderToStaticMarkup(
      <QueryClientProvider client={client}>
        <WithRouter>
          <ConversationList search={search} go={() => {}} />
        </WithRouter>
      </QueryClientProvider>,
    );
  } finally {
    client.clear();
  }
}

test('conversation list exposes complete, partial and unknown costs in both list sorts', () => {
  const rows = [
    rowOf({ id: 1, charge: 12000, chargeUsd: 0.024 }),
    rowOf({ id: 2, charge: 500, chargeUsd: null, chargePartial: true }),
    rowOf({ id: 3 }),
  ];
  const recent = renderConversationList({}, rows);
  expect(recent).toContain('aria-pressed="true">最近活跃</button>');
  expect(recent).toContain('aria-pressed="false">费用从高到低</button>');
  expect(recent).not.toContain('>请求失败</button>');
  expect(recent).toContain('$0.024 · 12,000 quota');
  expect(recent).toContain('已知合计 500 quota，USD 有 2 条费用未知');
  const byCost = renderConversationList({ sort: 'cost' }, rows);
  expect(byCost).toContain('aria-pressed="false">最近活跃</button>');
  expect(byCost).toContain('aria-pressed="true">费用从高到低</button>');
  expect(byCost).toContain('aria-label="移除费用从高到低"');
  expect(byCost).toContain('title="仅汇总本会话已收录请求的费用">$0.024 · 12,000 quota</span>');
  expect(byCost).toContain('已知合计 500 quota，USD 有 2 条费用未知');
  expect(byCost).toContain('费用未知');
  expect(byCost).not.toContain('至少');
  expect(byCost.match(/class="cost"/g)?.length).toBe(3);
});

const searchOps = [
  { kind: 'search' as const, text: '<b>bun sqlite</b> wal' },
  { kind: 'open' as const, text: 'https://example.com/a?x=<y>' },
  { kind: 'find' as const, text: 'checkpoint' },
];

test('tool results with linked searches show one search block each and keep other parts', () => {
  const tool: MessageView = {
    ...base,
    messageId: 'tool',
    kind: 'tool_result',
    name: 'exec',
    searches: [
      { recordId: 41, operations: searchOps, resultCount: 7 },
      { recordId: 42, operations: [{ kind: 'image', text: 'cats' }], resultCount: null },
    ],
    parts: [
      { partIndex: 0, partKind: 'text', partTotal: 9, text: 'exit 0 ok', continuation: null },
    ],
  };
  const html = renderTurnView(summaryOf({}), [tool]);
  expect(html.split('<strong>联网搜索</strong>').length - 1).toBe(2);
  expect(html).toContain('7 条结果');
  expect(html.split('条结果').length - 1).toBe(1);
  expect(html).toContain('>搜索</span>');
  expect(html).toContain('>打开</span>');
  expect(html).toContain('>查找</span>');
  expect(html).toContain('>图片</span>');
  // Operation text is escaped and URLs are plain text, never links or fetched resources.
  expect(html).toContain('&lt;b&gt;bun sqlite&lt;/b&gt; wal');
  expect(html).toContain('https://example.com/a?x=&lt;y&gt;');
  expect(html).not.toContain('href="https://example.com');
  expect(html).not.toContain('<b>bun');
  // Links open the search request in the request reader, keeping filters.
  expect(html).toContain('href="/?tab=requests&amp;r=41&amp;user=alice">查看搜索请求</a>');
  expect(html).toContain('href="/?tab=requests&amp;r=42&amp;user=alice">查看搜索请求</a>');
  expect(html).toContain('exit 0 ok');
});

test('step details show capture truncation at the response and the independent stop reason', () => {
  const html = renderTurnView(summaryOf({ truncated: true, stopReason: 'length' }), [reply]);
  expect(html).toContain('网关只记录了这次回复的一部分。');
  expect(html).toContain('<dt>停止原因</dt><dd>length</dd>');
  expect(renderTurnView(summaryOf({}), [reply])).not.toContain('网关只记录');
});
test('conversation header counts attached web searches only when there are some', () => {
  expect(renderHeader({ searchCount: 3 })).toContain('含联网搜索 <b>3</b> 次');
  expect(renderHeader({ searchCount: 0 })).not.toContain('联网搜索');
  expect(renderHeader({})).not.toContain('联网搜索');
});

function requestRow(extra: Partial<RequestRow>): RequestRow {
  return {
    recordId: 41,
    requestId: 'req-search',
    receivedAt: 0,
    source: 's',
    user: 'u',
    token: 'k',
    model: 'gpt-search',
    protocol: 'openai_alpha_search',
    failed: false,
    truncated: false,
    media: false,
    durationMs: null,
    inputTokens: null,
    outputTokens: null,
    charge: 5000,
    conversationId: null,
    turnIndex: null,
    cacheReadTokens: null,
    cacheWriteTokens: null,
    inputTotalTokens: null,
    chargeUsd: 0.01,
    search: null,
    ...extra,
  };
}

const searchRow = requestRow({
  search: { operations: searchOps, resultCount: 7, linked: { conversationId: 5, turnIndex: 12 } },
});

test('request rows summarise searches and flag recorded failures', () => {
  const search: AppSearch = { tab: 'requests' };
  const client = createDashboardQueryClient();
  client.setQueryData(requestsQuery(search).queryKey, {
    rows: [
      searchRow,
      requestRow({ recordId: 50, requestId: 'req-cut', truncated: true }),
      requestRow({ recordId: 51, requestId: 'req-error', failed: true }),
      requestRow({
        recordId: 52,
        requestId: 'req-plain',
        inputTokens: 1201,
        outputTokens: 0,
      }),
    ],
    cursor: null,
  });
  try {
    const html = renderToStaticMarkup(
      <QueryClientProvider client={client}>
        <WithRouter>
          <RequestList search={search} go={() => {}} />
        </WithRouter>
      </QueryClientProvider>,
    );
    expect(html).toContain('联网搜索</span> 搜索「&lt;b&gt;bun sqlite&lt;/b&gt; wal」 等 3 项');
    expect(html).toContain('7 条结果');
    expect(html).toContain('会话 #5 的请求步骤 12 使用');
    expect(html).toContain('<span title="1201 → 0">1.2K → 0</span>');
    expect(html).not.toContain('>完整</span>');
    expect(html).toContain('>请求失败</button>');
    expect(html).toContain('>请求失败</span>');
    expect(html).not.toContain('网关只记录');
  } finally {
    client.clear();
  }
});

function viewOf(path: string[], extra: Partial<RecordView>): RecordView {
  return {
    meta: {
      id: 41,
      received_at: 0,
      source: 's',
      upload_id: 'u',
      host_request_id: 'req-search',
      model: 'gpt-search',
      channel: '',
      user_label: 'u',
      token_label: 'k',
      outcome: 'ok',
      truncated: 0,
      media: 0,
      duration_ms: null,
      audit_at: 1,
      report_started_at: null,
      body_hash: '',
      body_length: 0,
      storage_mode: 'item_cas',
    },
    path,
    node: { kind: 'object', preview: '', count: 0 },
    entries: [],
    text: null,
    offset: 0,
    nextOffset: null,
    total: 0,
    sections: [],
    ...extra,
  };
}

function renderRequestReader(search: AppSearch, row: RequestRow | null, output: string | null) {
  const client = createDashboardQueryClient();
  if (row) client.setQueryData(requestQuery(41).queryKey, row);
  client.setQueryData(recordViewQuery(41, [], 0).queryKey, viewOf([], {}));
  if (output !== null)
    client.setQueryData(
      recordViewQuery(41, SEARCH_OUTPUT_PATH, 0).queryKey,
      viewOf(SEARCH_OUTPUT_PATH, {
        node: { kind: 'string', preview: '', count: 20000 },
        text: output,
        nextOffset: 8192,
        total: 20000,
      }),
    );
  try {
    return renderToStaticMarkup(
      <QueryClientProvider client={client}>
        <WithRouter>
          <RequestReader recordId={41} search={search} />
        </WithRouter>
      </QueryClientProvider>,
    );
  } finally {
    client.clear();
  }
}

test('the request reader explains the gateway limit for truncated image responses', () => {
  const image = requestRow({ protocol: 'openai_image', truncated: true });
  const html = renderRequestReader({}, image, null);
  expect(html).toContain('图片响应超过网关的 1 MiB 采集上限');
  expect(html).not.toContain('请求失败');
  expect(renderRequestReader({}, { ...image, truncated: false }, null)).not.toContain('采集上限');
  expect(renderRequestReader({}, { ...image, protocol: 'openai_responses' }, null)).toContain(
    '网关只记录了这次回复的一部分。',
  );
});

test('the search request reader shows operations, results, consuming turn and paged output', () => {
  const search: AppSearch = { tab: 'requests', r: 41 };
  const html = renderRequestReader(search, searchRow, 'Result <1> from the web');
  expect(html).toContain('<h1>搜索「&lt;b&gt;bun sqlite&lt;/b&gt; wal」 等 3 项</h1>');
  expect(html).toContain('<b>7</b> 条结果');
  expect(html).toContain('>打开</span>');
  expect(html).toContain('href="/?tab=requests&amp;c=5&amp;t=12"');
  expect(html).toContain('会话 #5 的请求步骤 12');
  expect(html).toContain('$0.010 · 5,000 quota');
  expect(html).toContain('搜索返回给模型的文本');
  expect(html).toContain('Result &lt;1&gt; from the web');
  expect(html).toContain('0–8,192 / 20,000 字');
  expect(html).toContain('原始数据');
  expect(html).not.toContain('这条请求未归入会话');
  const unlinked = renderRequestReader(
    search,
    requestRow({ search: { operations: [], resultCount: null, linked: null } }),
    'out',
  );
  expect(unlinked).toContain('没有找到唯一使用这次搜索输出的工具结果');
  expect(unlinked).toContain('没有记录到具体操作');
  // Non-search requests keep the plain raw-data reader.
  for (const protocol of ['openai_image', 'openai_responses']) {
    const plain = renderRequestReader(search, requestRow({ protocol }), null);
    expect(plain).toContain('这条请求未归入会话');
    expect(plain).not.toContain('搜索返回给模型的文本');
  }
});

test('the request reader shows the missing-source state when its row is gone', async () => {
  const client = createDashboardQueryClient();
  // A cached error is otherwise re-fetched (and shown as pending) on mount.
  client.setQueryDefaults(requestQuery(41).queryKey, { retryOnMount: false });
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async () => new Response('{}', { status: 404 })) as unknown as typeof fetch;
  try {
    await client.prefetchQuery(requestQuery(41));
  } finally {
    globalThis.fetch = realFetch;
  }
  client.setQueryData(recordViewQuery(41, [], 0).queryKey, viewOf([], {}));
  try {
    const html = renderToStaticMarkup(
      <QueryClientProvider client={client}>
        <WithRouter>
          <RequestReader recordId={41} search={{ tab: 'requests', r: 41 }} />
        </WithRouter>
      </QueryClientProvider>,
    );
    expect(html).toContain('没有找到这条内容，它可能已被容量清理删除。');
    expect(html).not.toContain('这条请求未归入会话');
  } finally {
    client.clear();
  }
});

test('jump controls stay visible and activity announces a dialog', () => {
  const html = renderToStaticMarkup(
    <JumpControls toTop={() => {}} toEnd={() => {}} toActivity={() => {}} />,
  );
  expect(html).toContain(
    '<button type="button" class="jump-button" title="从会话开头阅读">↑ 回到开头</button>',
  );
  expect(html).toContain(
    '<button type="button" class="jump-button" title="跳到最近一次交互">↓ 最新</button>',
  );
  expect(html).toContain('aria-haspopup="dialog">会话活动</button>');
});

function renderInteraction(
  messages: InteractionMessage[],
  anchor?: number,
  failed = false,
  focused = false,
  hasProcess = true,
) {
  const summary: InteractionSummary = {
    id: 1,
    firstTurn: 1,
    firstAt: 0,
    lastAt: 1000,
    stepCount: 32,
    hasProcess,
    failed,
    messages,
    messageCursor: null,
  };
  const client = createDashboardQueryClient();
  for (const stepAnchor of [undefined, anchor]) {
    client.setQueryData(interactionStepsQuery(1, summary.id, stepAnchor).queryKey, {
      pages: [
        {
          fragments: [{ type: 'turn', turn: summaryOf({ turnIndex: 6, failed: true }) }],
          cursor: null,
        },
      ],
      pageParams: [null],
    });
  }
  try {
    return renderToStaticMarkup(
      <QueryClientProvider client={client}>
        <WithRouter>
          <InteractionCard
            id={1}
            summary={summary}
            anchor={anchor}
            focused={focused}
            search={{}}
            branches={new Map()}
            openRaw={() => {}}
          />
        </WithRouter>
      </QueryClientProvider>,
    );
  } finally {
    client.clear();
  }
}

const readingMessage = {
  order: 0,
  truncated: false,
  continuation: null,
};

test('interaction prompts, replies and refusals default to Markdown with individual source toggles', () => {
  const html = renderInteraction([
    { ...readingMessage, id: 'prompt', kind: 'user', turnIndex: 1, text: '**问题**' },
    { ...readingMessage, id: 'answer', kind: 'assistant', turnIndex: 2, text: '**说明**' },
    { ...readingMessage, id: 'refusal', kind: 'refusal', turnIndex: 3, text: '**拒绝**' },
  ]);
  expect(html.match(/aria-pressed="false">原文<\/button>/g)).toHaveLength(3);
  expect(html).toContain('<strong>问题</strong>');
  expect(html).toContain('<strong>说明</strong>');
  expect(html).toContain('<strong>拒绝</strong>');
});

test('a direct reply keeps the request ledger and omits the empty process disclosure', () => {
  const html = renderInteraction(
    [
      { ...readingMessage, id: 'q', kind: 'user', turnIndex: 1, text: '提问' },
      { ...readingMessage, id: 'a', kind: 'assistant', turnIndex: 1, text: '直接答复' },
    ],
    undefined,
    false,
    false,
    false,
  );
  expect(html).toContain('条请求');
  expect(html).toContain('直接答复');
  expect(html).not.toContain('执行过程');
  expect(html).not.toContain('未记录执行步骤');
});

test('a grouped interaction exposes chronological prompts and the final reply without step contents', () => {
  const html = renderInteraction([
    { ...readingMessage, id: 'final', kind: 'assistant', turnIndex: 32, text: '<b>终稿</b>' },
    { ...readingMessage, id: 'steer', kind: 'user', turnIndex: 8, text: '原样保留' },
    { ...readingMessage, id: 'prompt', kind: 'user', turnIndex: 1, text: '原样保留' },
  ]);
  expect(html.match(/原样保留/g)).toHaveLength(2);
  expect(html.lastIndexOf('原样保留')).toBeLessThan(html.indexOf('执行过程'));
  expect(html.indexOf('执行过程')).toBeLessThan(html.indexOf('&lt;b&gt;终稿'));
  expect(html).toContain('最终答复');
  expect(html).toContain('32 条请求');
  expect(html).not.toContain('未见最终答复');
  expect(html).not.toContain('class="interaction-steps"');
  expect(html).not.toContain('<b>终稿');
});

test('a prompt has one collapsed context disclosure immediately before it', () => {
  const html = renderInteraction([
    {
      ...readingMessage,
      id: 'first-question',
      kind: 'user',
      turnIndex: 1,
      text: '第一条提问',
    },
    {
      ...readingMessage,
      id: 'first-answer',
      kind: 'assistant',
      turnIndex: 2,
      text: '已收到第一条',
    },
    {
      ...readingMessage,
      id: 'later-question',
      kind: 'user',
      turnIndex: 3,
      text: '补充提问',
      inputContext: [
        {
          id: 'time',
          kind: 'client_time',
          label: '客户端时间',
          source: { turnIndex: 3, recordId: 43, messageIndex: 4, partIndex: 0 },
          continuation: 'lazy-time',
        },
        {
          id: 'env',
          kind: 'environment_context',
          label: '环境上下文',
          source: { turnIndex: 3, recordId: 43, messageIndex: 5, partIndex: 0 },
          continuation: 'lazy-env',
        },
      ],
    },
  ]);
  expect(html.indexOf('已收到第一条')).toBeLessThan(html.indexOf('输入上下文'));
  expect(html.indexOf('输入上下文')).toBeLessThan(html.indexOf('补充提问'));
  expect(html.match(/<details class="interaction-context">/g)).toHaveLength(1);
  expect(html.match(/context-source">请求 3</g)).toHaveLength(1);
  expect(html).toContain(
    '</summary></details><div class="interaction-message interaction-message-user">',
  );
  expect(html).not.toContain('interaction-context-body');
  expect(html).not.toContain('lazy-env');
  expect(html).not.toContain('interaction-steps');
});

test('opening the request list mounts only the request rows', () => {
  const client = createDashboardQueryClient();
  client.setQueryData(interactionRequestsQuery(1, 1).queryKey, {
    pages: [{ turns: [summaryOf({ turnIndex: 6, failed: true })], cursor: null }],
    pageParams: [null],
  });
  try {
    const html = renderToStaticMarkup(
      <QueryClientProvider client={client}>
        <WithRouter>
          <InteractionRequests id={1} interaction={1} search={{}} openRaw={() => {}} />
        </WithRouter>
      </QueryClientProvider>,
    );
    expect(html).toContain('请求 6');
    expect(html).toContain('请求失败');
    expect(html).not.toContain('interaction-request-body');
    expect(html).not.toContain('interaction-process');
  } finally {
    client.clear();
  }
});

test('a focused interaction link starts at the heading with execution closed', () => {
  const html = renderInteraction([], undefined, false, true);
  expect(html).toContain('class="interaction interaction-target"');
  expect(html).toContain('<h2 tabindex="-1">');
  expect(html).not.toContain('class="interaction-steps"');
});

test('a tool-only interaction leaves the final reply unknown and a request link reveals the failed step', () => {
  const html = renderInteraction([], 6, true);
  expect(html).toContain('未见最终答复');
  expect(html).toContain('最新请求失败');
  expect(html).toContain('请求步骤 6，已定位');
  expect(html).toContain('req-6');
  expect(html).toContain('请求失败');
  expect(html).toContain('原始数据');
  expect(html).not.toContain('请求详情');
});

test('the interaction shows a recorded refusal as its own outcome', () => {
  const html = renderInteraction([
    {
      ...readingMessage,
      id: 'refusal',
      kind: 'refusal',
      turnIndex: 1,
      text: '不能执行',
      truncated: true,
    },
  ]);
  expect(html).toContain('拒绝回答');
  expect(html).toContain('不能执行');
  expect(html).toContain('网关只记录了这次回复的一部分');
  expect(html).not.toContain('未见最终答复');
});

test('the interaction distinguishes partial, staged and verified answer evidence', () => {
  const html = renderInteraction([
    {
      ...readingMessage,
      id: 'stage',
      kind: 'assistant',
      turnIndex: 1,
      text: '继续',
      stage: true,
    },
    {
      ...readingMessage,
      id: 'partial',
      kind: 'assistant',
      turnIndex: 2,
      text: '已收到片段',
      partial: true,
      failed: true,
      source: { recordId: 12, requestId: 'req-12' },
    },
    {
      ...readingMessage,
      id: 'verified',
      kind: 'assistant',
      turnIndex: 3,
      text: '已补证正文',
      truncated: true,
      source: { recordId: 13, requestId: 'req-13' },
      verifiedBy: { recordId: 14, requestId: 'req-14' },
    },
  ]);
  expect(html).toContain('阶段性答复');
  expect(html).toContain('已收到的答复');
  expect(html).toContain('原请求失败');
  expect(html).toContain('正文已由后续请求中的同一条消息核验');
  expect(html).toContain('aria-label="查看原请求 req-13"');
  expect(html).toContain('aria-label="查看补证请求 req-14"');
});

test('management navigation marks one current page, including links with obsolete parameters', () => {
  const root = createRootRoute();
  const index = createRoute({
    getParentRoute: () => root,
    path: '/',
    validateSearch: appSearchSchema,
  });
  const activityRoute = createRoute({ getParentRoute: () => root, path: '/activity' });
  const routeTree = root.addChildren([index, activityRoute]);
  const client = createDashboardQueryClient();
  const cases: [string, AppSearch, string][] = [
    ['/', {}, '最近会话'],
    ['/?c=16', { c: 16 }, '最近会话'],
    ['/?tab=requests&c=16&t=3', { tab: 'requests', c: 16, t: 3 }, '请求记录'],
    ['/?tab=requests&status=partial', { tab: 'requests' }, '请求记录'],
    ['/activity?old=1', {}, '活动总览'],
  ];
  try {
    for (const [url, search, current] of cases) {
      const router = createRouter({
        routeTree,
        history: createMemoryHistory({ initialEntries: [url] }),
      });
      const html = renderToStaticMarkup(
        <QueryClientProvider client={client}>
          <RouterContextProvider router={router}>
            <TopBar
              search={search}
              go={() => {}}
              refresh={() => {}}
              activity={url.startsWith('/activity')}
            />
          </RouterContextProvider>
        </QueryClientProvider>,
      );
      const sidebar = html.match(/<aside[^>]*class="sidebar"[^>]*>(.*?)<\/aside>/s)?.[1] ?? '';
      expect(sidebar).toContain('aria-expanded="true"');
      expect(sidebar).not.toContain('<search');
      expect(html).toMatch(/<header class="topbar">\s*<search/);
      const nav = sidebar.match(/<nav[^>]*aria-label="管理视图"[^>]*>(.*?)<\/nav>/s)?.[1] ?? '';
      const marked = [...nav.matchAll(/<a\b[^>]*aria-current="page"[^>]*>/g)];
      expect(marked.map(([link]) => link.match(/aria-label="([^"]+)"/)?.[1])).toEqual([current]);
    }
  } finally {
    client.clear();
  }
});

test('filtered conversation rows show the latest prompt, matched cost and exact interaction', () => {
  const row = rowOf({
    id: 17,
    title: '最初的问题',
    charge: 1000,
    chargeUsd: 1,
    match: {
      at: Date.UTC(2026, 11, 11),
      timeSource: 'received',
      turnIndex: 2,
      preview: '最新的问题',
      cost: costFixture(900, 0.9),
    },
  });
  const html = renderConversationList({ model: 'B' }, [row]);
  expect(html).toContain('范围费用 $0.90 · 900 quota');
  expect(html).toContain('title="整段费用：$1.00 · 1,000 quota · 范围和整段均仅统计已收录请求"');
  expect(html).toContain('最新的问题');
  expect(html).toContain('title="收录时间 ');
  expect(html).toContain('focus=interaction');
  expect(html).toContain('t=2');
  const plain = renderConversationList({}, [row]);
  expect(plain).not.toContain('范围费用');
  expect(plain).toContain('最新的问题');
});

test('a selected search hit highlights literal source only in the matched message and shows round fees', () => {
  const client = createDashboardQueryClient();
  const text = '<i>中文</i>';
  const hit = {
    conversationId: 3,
    interactionId: 4,
    turnIndex: 2,
    recordId: 92,
    messageId: '92:output:0',
    messageIndex: 0,
    role: 'assistant' as const,
    at: 1,
    timeSource: 'started' as const,
    excerpt: { text, start: 0, matchStart: 3, matchEnd: 5 },
    textContinuation: 'signed-token',
    messageCursor: null,
  };
  const summary: InteractionSummary = {
    id: 4,
    firstTurn: 1,
    firstAt: 0,
    lastAt: 1,
    stepCount: 2,
    hasProcess: false,
    failed: false,
    messages: [
      { ...readingMessage, id: '91:input:0', kind: 'user', turnIndex: 1, text },
      { ...readingMessage, id: hit.messageId, kind: 'assistant', turnIndex: 2, text },
    ],
    messageCursor: null,
    archivedCost: costFixture(900, 0.9),
  };
  try {
    const html = renderToStaticMarkup(
      <QueryClientProvider client={client}>
        <WithRouter>
          <SearchSelection value={{ hit, select: () => {} }}>
            <InteractionCard
              id={3}
              summary={summary}
              focused
              search={{ c: 3, t: 2, focus: 'interaction' }}
              branches={new Map()}
              openRaw={() => {}}
            />
          </SearchSelection>
        </WithRouter>
      </QueryClientProvider>,
    );
    expect(html).toContain('本轮 $0.90 · 900 quota');
    expect(html).toContain('&lt;i&gt;<mark>中文</mark>&lt;/i&gt;');
    expect(html.match(/<mark>/g)).toHaveLength(1);
    expect(html).not.toContain('signed-token');
  } finally {
    client.clear();
  }
});

test('reader labels each output at its source, including repeated models, stages and refusals', () => {
  const html = renderInteraction([
    { ...readingMessage, id: 'prompt', kind: 'user', turnIndex: 1, text: '提问', model: 'hidden' },
    {
      ...readingMessage,
      id: 'stage',
      kind: 'assistant',
      turnIndex: 1,
      text: '过程',
      stage: true,
      model: 'model-a',
      thinking: { effort: 'high' },
    },
    {
      ...readingMessage,
      id: 'answer',
      kind: 'assistant',
      turnIndex: 2,
      text: '答复',
      model: 'model-a',
      thinking: { effort: 'xhigh' },
    },
    {
      ...readingMessage,
      id: 'refusal',
      kind: 'refusal',
      turnIndex: 3,
      text: '拒绝',
      model: 'model-b',
      thinking: { mode: 'adaptive', effort: 'medium' },
    },
  ]);
  expect(html.match(/<bdi>model-a<\/bdi>/g)).toHaveLength(2);
  expect(html).not.toContain('<bdi>hidden</bdi>');
  expect(html).toContain(' · High</span>');
  expect(html).toContain(' · XHigh</span>');
  expect(html).toContain(' · Adaptive · Medium</span>');
  expect(html).not.toContain('切换至');
});

test('request heading separates budget from reported usage and exposes upstream mapping in details', () => {
  const html = renderTurnView(
    summaryOf({
      thinking: { mode: 'enabled', budget: 8192, reasoningTokens: 0, upstreamModel: 'mapped' },
    }),
    [],
  );
  expect(html.slice(0, html.indexOf('<details'))).toContain('已启用 · 预算 8,192 Token');
  expect(html).toContain('<dt>推理用量</dt><dd>0 Token</dd>');
  expect(html).toContain('<dt>上游模型</dt><dd>mapped</dd>');
  const missing = renderTurnView(summaryOf({}), []);
  expect(missing).toContain('<dt>思考配置</dt><dd>未记录</dd>');
  expect(missing).not.toContain('推理用量');
});

test('conversation heading uses a compact model count and opens usage on demand', () => {
  expect(renderHeader({ models: ['m1', 'm2', 'm3', 'm4'], modelCount: 8 })).toContain(
    '>8 个模型</span>',
  );
  expect(renderHeader({ models: ['model-a'] })).toContain('>model-a</span>');
  expect(renderHeader({ models: ['', 'known'], modelCount: 2 })).toContain(
    '>known · 另有未知</span>',
  );
  expect(renderHeader({ models: [''] })).toContain('>未知模型</span>');
});
