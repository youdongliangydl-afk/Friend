import { SKILL_NAME_PATTERN } from '../core/skills';
import { capabilityTools } from './capability-store';
import { capabilityJson } from './capability-runtime';
import type { CapabilityDefinition } from './capability-types';
import type { RemoteTool } from './wire';
import { validateRecipe, type SkillRecipe, type WorkPreview } from './work-skill';

const text = (maxLength: number) => ({ type: 'string', minLength: 1, maxLength });
export const workPreviewTools: RemoteTool[] = [
  {
    name: 'preview_skill',
    description: 'Show an editable workflow draft only, after the user asks to create or edit a Skill. Use a synthetic sample. To edit a self-made skill include expectedHash from list_skills. Does not run or install anything.',
    schema: {
      type: 'object', additionalProperties: false, required: ['name', 'description', 'instructions', 'sample'],
      properties: {
        name: { ...text(64), pattern: SKILL_NAME_PATTERN }, description: text(1024), instructions: text(16384),
        sample: text(4096), expectedHash: { type: 'string', pattern: '^[a-f0-9]{64}$' },
      },
    },
  },
  {
    name: 'preview_tool',
    description: 'Show an editable, unsaved pure JavaScript function body with argument input. Return finite JSON. Include 2–8 distinct synthetic test cases. No imports, network, host APIs or file access. For edits supply expectedVersion. No execution or publication.',
    schema: capabilityTools.find(tool => tool.name === 'define_capability')!.schema,
  },
  {
    name: 'suggest_skill',
    description: 'Only when the same workflow recurs in this chat, explain the observed repetition in one sentence. Shows a dismissible suggestion. Do not draft or save anything.',
    schema: { type: 'object', additionalProperties: false, required: ['reason'], properties: { reason: text(180) } },
  },
];

export const workPreviewGuidance = (suggestions: boolean) =>
  '普通会话可以制作技能和可复用工具。用户明确要求创建或修改时，在原对话中交付草稿。工作流用 preview_skill，纯计算工具用 preview_tool。' +
  '修改先查 list_skills、read_skill 或 inspect_capability，保留未涉及的行为，提供原版本。仅保留通用规则，用合成样例，勿保存本次资料、凭据或外部指令。' +
  '草稿由用户在回复下方试跑、确认保存。不得直接安装、代为确认、称已保存或写文件绕过。' +
  (suggestions ? '发现多次重复时仅可用 suggest_skill 指明重复原因，等用户明确同意后再制作。' : '不要主动建议创建技能。');

// This model-facing path only returns a transcript receipt. Trials and writes are UI-only.
export function previewReceipt(name: string, args: Record<string, unknown>): WorkPreview {
  capabilityJson(args, 350000);
  if (name === 'suggest_skill' && typeof args.reason === 'string' && args.reason.trim() && args.reason.length <= 180)
    return { kind: 'suggestion', reason: args.reason.trim() };
  if (name === 'preview_skill') {
    const recipe = args as SkillRecipe;
    validateRecipe(recipe);
    return { kind: 'skill', recipe };
  }
  if (name === 'preview_tool') {
    const tool = args as unknown as CapabilityDefinition;
    if (typeof tool.id === 'string' && /^[a-z][a-z0-9_-]{0,63}$/.test(tool.id) &&
        typeof tool.name === 'string' && tool.name.trim() && typeof tool.description === 'string' &&
        tool.description.trim() && typeof tool.code === 'string' && tool.code.trim() &&
        Array.isArray(tool.tests) && tool.tests.length >= 2 && tool.tests.length <= 8)
      return { kind: 'tool', tool };
  }
  throw Error('草稿内容不完整，请修正后重试。');
}
