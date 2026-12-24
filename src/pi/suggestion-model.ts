import { connectModelRuntime } from './engine-session';
import type { OpenAIConfig } from './model-config';
import { parseSuggestions, suggestionSystem, type SuggestionInput } from './suggestions';

export async function generateSuggestions(input: SuggestionInput, config: OpenAIConfig) {
  const { modelRuntime, model, thinkingLevel } = await connectModelRuntime(config);
  const result = await modelRuntime.completeSimple(
    model,
    {
      systemPrompt: suggestionSystem,
      messages: [{ role: 'user', content: JSON.stringify(input), timestamp: Date.now() }],
    },
    {
      maxTokens: Math.min(2048, model.maxTokens),
      reasoning: thinkingLevel === 'off' ? undefined : thinkingLevel,
      signal: AbortSignal.timeout(Math.min(25000, config.timeoutMs ?? 25000)),
    },
  );
  if (result.stopReason !== 'stop') return {};
  const text = result.content.flatMap((part) => (part.type === 'text' ? [part.text] : [])).join('');
  return parseSuggestions(text, input);
}
