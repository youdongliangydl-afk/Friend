import { connectModelRuntime } from './engine-session';
import type { OpenAIConfig } from './model-config';
import type { SkillRecipe } from './work-skill';

// There is no session manager, file access, conversation history or tool set in this worker.
export async function runSkillTrial(input: Pick<SkillRecipe, 'instructions' | 'sample'>, config: OpenAIConfig) {
  const { modelRuntime, model, thinkingLevel } = await connectModelRuntime(config);
  const result = await modelRuntime.completeSimple(model, {
    systemPrompt: '在只读环境中试跑一份技能草稿。仅用给定样例按规则产生可核对的输出。' +
      '无法仅靠样例完成时说明缺失条件。不要假设执行了任何工具或文件操作，不对是否保存作判断。',
    messages: [{ role: 'user', content: JSON.stringify(input), timestamp: Date.now() }],
  }, {
    maxTokens: Math.min(4096, model.maxTokens),
    reasoning: thinkingLevel === 'off' ? undefined : thinkingLevel,
    signal: AbortSignal.timeout(Math.min(config.timeoutMs ?? 60000, 60000)),
  });
  const text = result.content.flatMap(part => part.type === 'text' ? [part.text] : []).join('').trim();
  if (result.stopReason !== 'stop' || !text || text.length > 32768) throw Error('没有完整的试跑结果。');
  return text;
}
