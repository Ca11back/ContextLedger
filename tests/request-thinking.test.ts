import { expect, test } from 'bun:test';
import type { Envelope, JsonObject } from '../src/contracts';
import { requestThinking } from '../src/server/request-thinking';

function record(format: string, requestBody: unknown, response: JsonObject = {}): Envelope {
  return {
    version: 2,
    source: 'synthetic',
    upload_id: 'synthetic',
    context: { format, model: 'requested-model' },
    report: { request: { body: requestBody }, response },
  };
}

test('reads Chat effort and explicit zero from the final response body', () => {
  const envelope = record(
    'openai',
    { reasoning_effort: 'none' },
    {
      body: {
        usage: { completion_tokens: 20, completion_tokens_details: { reasoning_tokens: 0 } },
      },
    },
  );
  expect(requestThinking(envelope)).toEqual({ effort: 'none', reasoningTokens: 0 });
});

test('reads the Chat usage footer and excludes usage on an intermediate choice', () => {
  const pending = {
    data: {
      choices: [{ delta: { content: 'a' }, finish_reason: null }],
      usage: { completion_tokens_details: { reasoning_tokens: 2 } },
    },
  };
  const footer = {
    data: { choices: [], usage: { completion_tokens_details: { reasoning_tokens: 9 } } },
  };
  expect(requestThinking(record('openai', {}, { stream: true, events: [pending] }))).toEqual({});
  expect(
    requestThinking(record('openai', {}, { stream: true, events: [pending, footer] })),
  ).toEqual({ reasoningTokens: 9 });
});

test('uses a Responses terminal event from the report and the request effort', () => {
  const pending = {
    event: 'response.in_progress',
    data: {
      type: 'response.in_progress',
      response: { usage: { output_tokens_details: { reasoning_tokens: 99 } } },
    },
  };
  const terminal = {
    event: 'response.incomplete',
    data: {
      type: 'response.incomplete',
      response: {
        status: 'incomplete',
        reasoning: { effort: 'high' },
        usage: { output_tokens_details: { reasoning_tokens: 17 } },
      },
    },
  };
  const body = { reasoning: { effort: 'xhigh', summary: 'auto' } };
  expect(
    requestThinking(record('openai_responses', body, { stream: true, events: [pending] })),
  ).toEqual({ effort: 'xhigh' });
  expect(
    requestThinking(
      record('openai_responses', body, { stream: true, events: [pending, terminal] }),
    ),
  ).toEqual({ effort: 'xhigh', reasoningTokens: 17 });
});

test('reads Responses compaction controls and prefers the retained final body', () => {
  const body = { reasoning: { effort: 'persistent' } };
  const final = { usage: { output_tokens_details: { reasoning_tokens: 0 } } };
  expect(
    requestThinking(
      record('openai_responses_compaction', body, {
        body: final,
        events: [
          {
            data: {
              type: 'response.completed',
              response: { usage: { output_tokens_details: { reasoning_tokens: 111 } } },
            },
          },
        ],
      }),
    ),
  ).toEqual({ effort: 'persistent', reasoningTokens: 0 });
});

test('preserves Claude controls and reads the native thinking token breakdown', () => {
  const body = { thinking: { type: 'enabled', budget_tokens: 2048, display: 'omitted' } };
  const usage = { output_tokens: 42, output_tokens_details: { thinking_tokens: 11 } };
  expect(requestThinking(record('claude', body, { body: { usage } }))).toEqual({
    mode: 'enabled',
    budget: 2048,
    reasoningTokens: 11,
  });
  for (const mode of ['adaptive', 'disabled', 'between_tools'] as const) {
    expect(
      requestThinking(
        record('claude', { thinking: { type: mode }, output_config: { effort: 'low' } }),
      ),
    ).toEqual({ effort: 'low', mode });
  }
});

test('uses Claude terminal message_delta usage and excludes message_start usage', () => {
  const start = {
    data: {
      type: 'message_start',
      message: { usage: { output_tokens_details: { thinking_tokens: 3 } } },
    },
  };
  const lastDelta = {
    event: 'message_delta',
    data: {
      type: 'message_delta',
      delta: { stop_reason: 'end_turn' },
      usage: { output_tokens: 8, output_tokens_details: { thinking_tokens: 0 } },
    },
  };
  expect(requestThinking(record('claude', {}, { stream: true, events: [start] }))).toEqual({});
  expect(
    requestThinking(record('claude', {}, { stream: true, events: [start, lastDelta] })),
  ).toEqual({ reasoningTokens: 0 });
});

test('preserves Gemini native level and budget sentinels with either spelling', () => {
  expect(
    requestThinking(
      record(
        'gemini',
        {
          generation_config: { thinking_config: { thinking_level: 'MINIMAL' } },
        },
        { body: { usage_metadata: { thoughts_token_count: 0 } } },
      ),
    ),
  ).toEqual({
    effort: 'minimal',
    reasoningTokens: 0,
  });
  for (const budget of [-1, 0, 8192]) {
    expect(
      requestThinking(
        record('gemini', {
          generationConfig: { thinkingConfig: { thinkingBudget: budget } },
        }),
      ),
    ).toEqual({ budget });
  }
});

test('reads Gemini terminal usage and a usage-only footer following a finished candidate', () => {
  const pending = {
    data: {
      candidates: [{ finishReason: 'FINISH_REASON_UNSPECIFIED' }],
      usageMetadata: { thoughtsTokenCount: 2 },
    },
  };
  const terminal = {
    data: { candidates: [{ finish_reason: 'STOP' }], usageMetadata: { thoughtsTokenCount: 6 } },
  };
  const footer = { data: { usageMetadata: { thoughtsTokenCount: 8 } } };
  expect(requestThinking(record('gemini', {}, { stream: true, events: [pending] }))).toEqual({});
  expect(
    requestThinking(record('gemini', {}, { stream: true, events: [pending, terminal] })),
  ).toEqual({
    reasoningTokens: 6,
  });
  expect(
    requestThinking(record('gemini', {}, { stream: true, events: [pending, terminal, footer] })),
  ).toEqual({
    reasoningTokens: 8,
  });
});

test('rejects unknown and malformed fields without deriving strength or usage', () => {
  const response = {
    body: {
      reasoning: { effort: 'high' },
      usage: { completion_tokens: 50, output_tokens_details: { reasoning_tokens: '5' } },
      output: [{ type: 'reasoning', summary: ['source text'] }],
    },
  };
  expect(
    requestThinking(
      record('openai_responses', { reasoning: { effort: 'arbitrary'.repeat(32) } }, response),
    ),
  ).toEqual({});
  expect(
    requestThinking(
      record(
        'openai_responses',
        {},
        {
          body: {
            ...response.body,
            status: 'in_progress',
            usage: { output_tokens_details: { reasoning_tokens: 9 } },
          },
        },
      ),
    ),
  ).toEqual({});
  expect(
    requestThinking(record('claude', { thinking: { type: 'auto', budget_tokens: -1 } })),
  ).toEqual({});
  expect(
    requestThinking(
      record('gemini', {
        generationConfig: { thinkingConfig: { thinkingBudget: -2, includeThoughts: true } },
      }),
    ),
  ).toEqual({});
  for (const malformed of [-1, 0.5, Number.MAX_SAFE_INTEGER + 1, null, '0']) {
    expect(
      requestThinking(
        record(
          'openai',
          {},
          { body: { usage: { completion_tokens_details: { reasoning_tokens: malformed } } } },
        ),
      ),
    ).toEqual({});
  }
  expect(requestThinking(record('unknown', { reasoning_effort: 'high' }, response))).toEqual({});
});

test('includes only a distinct bounded gateway upstream model', () => {
  const envelope = record('openai', { model: 'body-only' }, { body: { model: 'response-only' } });
  expect(requestThinking(envelope)).toEqual({});
  envelope.context.upstreamModel = envelope.context.model;
  expect(requestThinking(envelope)).toEqual({});
  envelope.context.upstreamModel = 'x'.repeat(257);
  expect(requestThinking(envelope)).toEqual({});
  envelope.context.upstreamModel = 'provider/model';
  expect(requestThinking(envelope)).toEqual({ upstreamModel: 'provider/model' });
});

test('Chat-compatible requests preserve explicit mode and budget without guessing from a model', () => {
  expect(
    requestThinking(record('openai', { thinking: { type: 'enabled' }, reasoning_effort: 'high' })),
  ).toEqual({ mode: 'enabled', effort: 'high' });
  expect(
    requestThinking(record('openai_responses', { enable_thinking: false, thinking_budget: 0 })),
  ).toEqual({ mode: 'disabled', budget: 0 });
  expect(
    requestThinking(record('openai', { thinking: { type: 'disabled' }, enable_thinking: true })),
  ).toEqual({});
  expect(
    requestThinking(
      record('openai', { model: 'demo-high', enable_thinking: 'true', thinking_budget: -1 }),
    ),
  ).toEqual({});
});

test('thinking effort and terminal usage are interpreted using the client protocol', () => {
  const raw = record(
    'claude',
    { messages: [{ role: 'user', content: 'question' }], reasoning_effort: 'high' },
    { body: { choices: [], usage: { completion_tokens_details: { reasoning_tokens: 42 } } } },
  );
  raw.context.entry = 'openai';
  expect(requestThinking(raw)).toEqual({ effort: 'high', reasoningTokens: 42 });
});
