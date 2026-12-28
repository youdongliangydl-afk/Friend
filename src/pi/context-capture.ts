import type { Api, AssistantMessage, Model, SimpleStreamOptions, TranscriptContext } from '@earendil-works/pi-ai';
import { getCurrentSystemMessage } from '@earendil-works/pi-ai/utils/transcript';
import { estimateTokens } from '@earendil-works/pi-coding-agent';
import { contextKeys, type ContextParts, type ContextStamp } from './context-usage';
import { recordedUsage } from './session-metrics';

export type InjectedFacts = { facts: string; recall?: string };
const stamps = new WeakMap<AssistantMessage, ContextStamp>();

/** Bind to the response object, never the latest session, clock or a neighboring model call. */
export function takeContextStamp(message: AssistantMessage) {
  const stamp = stamps.get(message);
  stamps.delete(message);
  return stamp;
}

function parts(): ContextParts {
  return { messages: 0, tools: 0, skills: 0, system: 0, memory: 0, other: 0 };
}

function toolGroup(name: string) {
  if (name === 'read_skill' || name === 'list_skills') return 'skills';
  return name === 'remember' ? 'memory' : 'tools';
}

function addResponse(result: ContextParts, message: AssistantMessage) {
  for (const block of message.content) {
    const group = block.type === 'toolCall' ? toolGroup(block.name) :
      block.type === 'thinking' ? 'other' : 'messages';
    result[group] += estimateTokens({ ...message, content: [block] });
  }
}

/** Pi's local estimator on the post-projection context supplied to the model adapter. */
function estimateRequest({ messages }: TranscriptContext, injected?: InjectedFacts) {
  const result = parts();
  const system = getCurrentSystemMessage(messages);
  if (system) {
    result.system = estimateTokens({ ...system, toolsAdded: undefined });
    result.tools = estimateTokens(system) - result.system;
  }
  for (const message of messages) {
    if (message.role === 'system') continue;
    if (message.role === 'assistant') {
      addResponse(result, message);
    } else if (message.role === 'toolResult') {
      result[toolGroup(message.toolName)] += estimateTokens(message);
    } else {
      const text = typeof message.content === 'string' ? message.content :
        message.content.length === 1 && message.content[0].type === 'text' ? message.content[0].text : undefined;
      if (injected && text === injected.facts) {
        // Use the exact worker-bound injection. User-typed tags are ordinary conversation.
        const memory = injected.recall ? estimateTokens({ ...message, content: injected.recall }) : 0;
        result.memory += memory;
        result.other += Math.max(0, estimateTokens(message) - memory);
        injected = undefined;
      } else result.messages += estimateTokens(message);
    }
  }
  return result;
}

// Use separate scales so a large measured response never distorts the input distribution.
function allocate(result: ContextParts, weights: ContextParts, tokens: number) {
  const total = contextKeys.reduce((sum, key) => sum + weights[key], 0);
  if (!total) {
    result.other += tokens;
    return;
  }
  let cumulative = 0, assigned = 0;
  for (const key of contextKeys) {
    cumulative += weights[key];
    const next = Math.round((cumulative / total) * tokens);
    result[key] += next - assigned;
    assigned = next;
  }
}

function object(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' ? value as Record<string, unknown> : {};
}

/** Inspect only the usage fields on parsed events. The SDK normalizes absent fields to zero. */
export function captureContext(
  model: Model<Api>, context: TranscriptContext, injected?: InjectedFacts, service?: string,
) {
  let input: unknown, output: unknown, cached: unknown;
  let weights: ContextParts | undefined;
  try {
    weights = estimateRequest(context, injected);
  } catch {
    // A nonstandard tool schema must not prevent a successful model request.
  }
  const observe = (data: unknown) => {
    const event = object(data);
    if (model.api === 'openai-completions' && event.usage) {
      const usage = object(event.usage);
      input = usage.prompt_tokens;
      output = usage.completion_tokens;
      cached = object(usage.prompt_tokens_details).cached_tokens ?? usage.prompt_cache_hit_tokens ?? usage.cached_tokens;
    } else if (model.api === 'openai-responses' && object(event.response).usage) {
      const usage = object(object(event.response).usage);
      input = usage.input_tokens;
      output = usage.output_tokens;
      cached = object(usage.input_tokens_details).cached_tokens;
    } else if (model.api === 'anthropic-messages') {
      const usage = object(object(event.message).usage ?? event.usage);
      input = usage.input_tokens ?? input;
      output = usage.output_tokens ?? output;
      cached = usage.cache_read_input_tokens ?? cached;
    } else if (model.api === 'google-generative-ai' && event.usageMetadata) {
      const usage = object(event.usageMetadata);
      input = usage.promptTokenCount;
      output = Number(usage.candidatesTokenCount) + Number(usage.thoughtsTokenCount ?? 0);
      cached = usage.cachedContentTokenCount;
    }
  };
  return {
    options(options?: SimpleStreamOptions): SimpleStreamOptions {
      return {
        ...options,
        onProviderStreamEvent(event, requestModel) {
          observe(event);
          return options?.onProviderStreamEvent?.(event, requestModel);
        },
      };
    },
    finish(message: AssistantMessage) {
      const usage = recordedUsage(message.usage);
      if (!usage) return;
      const prompt = usage.total - usage.output;
      // Anthropic's input excludes cache reads and writes. Other APIs include both.
      const validInput = input === (model.api === 'anthropic-messages' ? usage.input : prompt) && prompt > 0;
      const stamp: ContextStamp = {
        service,
        limit: model.contextWindow,
        cacheReported: validInput && cached === usage.cacheRead,
        complete: validInput && output === usage.output,
      };
      stamps.set(message, stamp);
      if (!stamp.complete || !weights) return;
      try {
        const result = parts(), reply = parts();
        addResponse(reply, message);
        allocate(result, weights, prompt);
        allocate(result, reply, usage.output);
        stamp.parts = result;
      } catch {
        // Keep the measured total if a reply block cannot be locally estimated.
      }
    },
  };
}
