import { type Envelope, type JsonObject, object } from '../contracts';
import type { RequestThinking } from '../conversation-contracts';
import { array, type CapturedEvent, capturedEvents, string } from './normalize/common';
import { bodyProtocol } from './normalize/protocol';

const openAIEfforts = new Set([
  'none',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
  'ultra',
  'persistent',
]);
const claudeEfforts = new Set(['low', 'medium', 'high', 'xhigh', 'max']);
const geminiLevels = new Set(['minimal', 'low', 'medium', 'high']);

function effort(value: unknown, allowed: ReadonlySet<string>): string | undefined {
  if (typeof value !== 'string' || value.length > 24) return undefined;
  const normalized = value.trim().toLowerCase();
  return allowed.has(normalized) ? normalized : undefined;
}

function tokenCount(value: unknown, minimum = 0): number | undefined {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= minimum) return value;
  return undefined;
}

function reasoningUsage(format: unknown, body: JsonObject): number | undefined {
  const usage = object(body.usage);
  switch (format) {
    case 'openai':
      return tokenCount(object(usage.completion_tokens_details).reasoning_tokens);
    case 'openai_responses':
    case 'openai_responses_compaction':
      if (body.status !== 'in_progress' && body.status !== 'queued')
        return tokenCount(object(usage.output_tokens_details).reasoning_tokens);
      break;
    case 'claude':
      return tokenCount(object(usage.output_tokens_details).thinking_tokens);
    case 'gemini': {
      const metadata = object(body.usageMetadata ?? body.usage_metadata);
      return tokenCount(metadata.thoughtsTokenCount ?? metadata.thoughts_token_count);
    }
  }
  return undefined;
}

function streamReasoningUsage(format: unknown, events: CapturedEvent[]): number | undefined {
  let result: number | undefined;
  let geminiFinished = false;
  for (const [index, { type, data }] of events.entries()) {
    switch (format) {
      case 'openai':
        // Chat's usage footer has no choices. Some providers report usage with the finish reason.
        if (
          Array.isArray(data.choices) &&
          (data.choices.length === 0 ||
            data.choices.some((choice) => string(object(choice).finish_reason)))
        )
          result = reasoningUsage(format, data) ?? result;
        break;
      case 'openai_responses':
      case 'openai_responses_compaction':
        if (
          type === 'response.completed' ||
          type === 'response.incomplete' ||
          type === 'response.failed'
        )
          result = reasoningUsage(format, object(data.response)) ?? result;
        break;
      case 'claude':
        if (
          type === 'message_delta' &&
          (string(object(data.delta).stop_reason) || events[index + 1]?.type === 'message_stop')
        )
          result = reasoningUsage(format, data) ?? result;
        break;
      case 'gemini': {
        const candidates = array(data.candidates);
        const feedback = object(data.promptFeedback ?? data.prompt_feedback);
        const block = string(feedback.blockReason ?? feedback.block_reason);
        const finished =
          (block && block !== 'BLOCK_REASON_UNSPECIFIED') ||
          candidates.some((value) => {
            const candidate = object(value);
            const reason = string(candidate.finishReason ?? candidate.finish_reason);
            return reason && reason !== 'FINISH_REASON_UNSPECIFIED';
          });
        if (finished || (geminiFinished && candidates.length === 0))
          result = reasoningUsage(format, data) ?? result;
        geminiFinished ||= Boolean(finished);
        break;
      }
    }
  }
  return result;
}

/** Project only explicit archived controls and terminal usage into compact request metadata. */
export function requestThinking(envelope: Envelope): RequestThinking {
  const { model, upstreamModel } = envelope.context;
  const body = object(object(envelope.report.request).body);
  const response = object(envelope.report.response);
  const events = capturedEvents(response.events);
  const format = bodyProtocol(envelope, events);
  let requestedEffort: string | undefined;
  let mode: RequestThinking['mode'];
  let budget: number | undefined;
  switch (format) {
    case 'openai':
    case 'openai_responses':
    case 'openai_responses_compaction': {
      requestedEffort = effort(
        format === 'openai' ? body.reasoning_effort : object(body.reasoning).effort,
        openAIEfforts,
      );
      // Some compatible clients send an explicit switch or token budget.
      // Do not resolve conflicting switches or derive the mode from a model name.
      const type = object(body.thinking).type;
      const enabled = body.enable_thinking;
      if (type === 'enabled' || type === 'disabled') mode = type;
      if (typeof enabled === 'boolean') {
        const toggle = enabled ? 'enabled' : 'disabled';
        mode = !mode || mode === toggle ? toggle : undefined;
      }
      budget = tokenCount(body.thinking_budget);
      break;
    }
    case 'claude': {
      const thinking = object(body.thinking);
      const type = thinking.type;
      if (
        type === 'adaptive' ||
        type === 'enabled' ||
        type === 'disabled' ||
        type === 'between_tools'
      )
        mode = type;
      if (mode === 'enabled') budget = tokenCount(thinking.budget_tokens, 1);
      requestedEffort = effort(object(body.output_config).effort, claudeEfforts);
      break;
    }
    case 'gemini': {
      const config = object(body.generationConfig ?? body.generation_config);
      const thinking = object(config.thinkingConfig ?? config.thinking_config);
      requestedEffort = effort(thinking.thinkingLevel ?? thinking.thinking_level, geminiLevels);
      budget = tokenCount(thinking.thinkingBudget ?? thinking.thinking_budget, -1);
      break;
    }
  }

  const result: RequestThinking = {};
  if (requestedEffort !== undefined) result.effort = requestedEffort;
  if (mode !== undefined) result.mode = mode;
  if (budget !== undefined) result.budget = budget;
  const usage =
    reasoningUsage(format, object(response.body)) ?? streamReasoningUsage(format, events);
  if (usage !== undefined) result.reasoningTokens = usage;
  if (
    typeof upstreamModel === 'string' &&
    upstreamModel.length <= 256 &&
    upstreamModel.trim() &&
    upstreamModel !== model
  )
    result.upstreamModel = upstreamModel;
  return result;
}
