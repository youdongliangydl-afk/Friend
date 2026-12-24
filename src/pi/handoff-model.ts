import { connectModelRuntime } from './engine-session';
import { handoffSystem, type HandoffInput } from './handoff';
import type { OpenAIConfig } from './model-config';

export async function generateHandoff(input: HandoffInput, config: OpenAIConfig) {
  const { modelRuntime, model, thinkingLevel } = await connectModelRuntime(config);
  const result = await modelRuntime.completeSimple(
    model,
    {
      systemPrompt: handoffSystem,
      messages: [{ role: 'user', content: input.prompt, timestamp: Date.now() }],
    },
    {
      maxTokens: input.maxTokens,
      reasoning: thinkingLevel === 'off' ? undefined : thinkingLevel,
      signal: AbortSignal.timeout(Math.min(config.timeoutMs ?? 90000, 90000)),
    },
  );
  const text = result.content
    .flatMap((part) => (part.type === 'text' ? [part.text] : []))
    .join('')
    .trim();
  if (result.stopReason !== 'stop' || !text || text.length > 160000) throw Error('模型未返回完整交接摘要');
  return text + '\n\n' + input.scope;
}
