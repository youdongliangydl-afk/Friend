import { getSupportedThinkingLevels } from '@earendil-works/pi-ai/models';
import { ANTHROPIC_MODELS } from '@earendil-works/pi-ai/providers/anthropic.models';
import { DEEPSEEK_MODELS } from '@earendil-works/pi-ai/providers/deepseek.models';
import { GOOGLE_MODELS } from '@earendil-works/pi-ai/providers/google.models';
import { MOONSHOTAI_CN_MODELS } from '@earendil-works/pi-ai/providers/moonshotai-cn.models';
import { OPENAI_MODELS } from '@earendil-works/pi-ai/providers/openai.models';
import { capabilityEndpoint } from '../model-endpoint';
import {
  canDisableThinking, configurableReasoningEfforts, protocolReasoningEfforts, thinkingChoices, validReasoningEffort,
} from '../session-thinking';
import type { ModelApi, ThinkingMode } from '../shared';

export type ReasoningSelection = {
  thinkingMode: ThinkingMode;
  reasoningEffort: string;
  reasoningEffortLevels?: string[];
  customEffort: string;
};
export type ReasoningForm = ReasoningSelection & {
  api: ModelApi;
  baseUrl: string;
  model: string;
};

const catalog = [
  ...Object.values(OPENAI_MODELS), ...Object.values(ANTHROPIC_MODELS), ...Object.values(GOOGLE_MODELS),
  ...Object.values(DEEPSEEK_MODELS), ...Object.values(MOONSHOTAI_CN_MODELS),
];

// Only use offline catalog data for the actual endpoint and API. A proxy or
// model alias may have different capabilities, even with the same display name.
export function reasoningOptions(form: ReasoningForm) {
  const address = capabilityEndpoint(form);
  const id = form.model.trim();
  const model = catalog.find(m => m.id === id && m.api === form.api && m.baseUrl === address);
  const mode = form.thinkingMode;
  const selected = mode === 'reasoning-effort' ? thinkingChoices(form) : [];
  const binary = mode !== 'default' && mode !== 'reasoning-effort';
  const compat = model?.api === 'openai-completions' ? model.compat : undefined;
  const switchesOnly = compat?.supportsReasoningEffort === false;
  const supported = model?.reasoning ? getSupportedThinkingLevels(model) : [];
  const wireLevels = supported.map(rank =>
    (model?.thinkingLevelMap?.[rank] ?? (rank === 'off' ? 'none' : rank)).toLowerCase());
  const candidates = model
    ? protocolReasoningEfforts(form.api).filter(level => !switchesOnly && wireLevels.includes(level))
    : configurableReasoningEfforts(form.api, selected);
  // Retain existing explicit choices, literal custom values and implicit legacy
  // profiles. Reading a form must never reconfigure an established connection.
  const options = [...new Set([...candidates, ...selected])];
  const allowCustom = !model && (form.api === 'openai-completions' || form.api === 'openai-responses');
  const flags = form.api === 'openai-completions' && (!model || switchesOnly || binary);
  const flagType = mode === 'enable-thinking' || mode === 'disable-thinking' ? 'qwen'
    : binary ? 'deepseek' : compat?.thinkingFormat;
  const canDisable = switchesOnly ? canDisableThinking(form)
    : !model || supported.includes('off') || mode === 'thinking-disabled' || mode === 'disable-thinking';
  return {
    selected, options, allowCustom, flags, flagType, canDisable,
    unknown: !model, unsupported: !!model && !model.reasoning && !binary && !selected.length,
  };
}

export function switchReasoning(thinkingMode: Exclude<ThinkingMode, 'reasoning-effort'>): ReasoningSelection {
  return { thinkingMode, reasoningEffort: '', reasoningEffortLevels: undefined, customEffort: '' };
}

// Run only after a change of destination. Merely opening or saving a legacy
// profile must not silently drop an override that the user knows works.
export function revalidateReasoning(form: ReasoningForm): Partial<ReasoningSelection> {
  const reset = switchReasoning('default');
  const next = reasoningOptions({ ...form, ...reset });
  if (form.thinkingMode === 'default' || next.unknown) return {};
  if (form.thinkingMode === 'reasoning-effort')
    return thinkingChoices(form).every(level => next.options.includes(level)) ? {} : reset;
  const off = form.thinkingMode === 'disable-thinking' || form.thinkingMode === 'thinking-disabled';
  const type = form.thinkingMode === 'disable-thinking' || form.thinkingMode === 'enable-thinking' ? 'qwen' : 'deepseek';
  return next.flags && (!off || next.canDisable) && next.flagType === type ? {} : reset;
}

export function editReasoning(form: ReasoningForm, level: string, action: 'toggle' | 'default'): ReasoningSelection {
  const { selected, options, allowCustom } = reasoningOptions(form);
  if (!options.includes(level) && !(allowCustom && validReasoningEffort(form.api, level)))
    throw new Error('此模型不支持所选推理等级');
  if (selected.includes(level) && action === 'toggle') {
    const remaining = selected.filter(v => v !== level);
    if (!remaining.length) return switchReasoning('default');
    return {
      thinkingMode: 'reasoning-effort', reasoningEffortLevels: remaining, customEffort: '',
      reasoningEffort: level === form.reasoningEffort ? remaining[0] : form.reasoningEffort,
    };
  }
  // Preserve the configured rank order, including a nonstandard ordering on an
  // imported profile. Insert new protocol ranks without sorting saved ranks.
  const next = [...selected];
  if (!next.includes(level)) {
    const rank = options.indexOf(level);
    const index = rank < 0 ? -1 : next.findIndex(v => options.indexOf(v) > rank);
    next.splice(index < 0 ? next.length : index, 0, level);
  }
  return {
    thinkingMode: 'reasoning-effort', customEffort: '',
    reasoningEffort: action === 'default' || !selected.length ? level : form.reasoningEffort,
    reasoningEffortLevels: selected.includes(level) ? form.reasoningEffortLevels : next,
  };
}
