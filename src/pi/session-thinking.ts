import type { ModelApi, ModelOptions, Profile } from './shared';

// Startup can create a session before the first connection exists. Resolve the
// displayed default only until a model is pinned, never across a stale binding.
export function thinkingProfile(
  profiles: readonly Profile[],
  binding: { profileId?: string; model?: string },
) {
  const profile = profiles.find((p) => binding.profileId ? p.id === binding.profileId : p.active);
  return binding.model && binding.model !== profile?.model ? undefined : profile;
}

export function protocolReasoningEfforts(api?: ModelApi): string[] {
  if (api === 'anthropic-messages') return ['none', 'low', 'medium', 'high', 'xhigh', 'max'];
  if (api === 'google-generative-ai') return ['none', 'low', 'medium', 'high'];
  return ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
}

export function validReasoningEffort(api: ModelApi | undefined, value: unknown): value is string {
  return (
    typeof value === 'string' &&
    /^[a-zA-Z][a-zA-Z0-9_.-]{0,31}$/.test(value) &&
    ((api !== 'anthropic-messages' && api !== 'google-generative-ai') ||
      protocolReasoningEfforts(api).includes(value))
  );
}
// Custom compatible services can opt in to these literal wire values. Never add
// them to existing model bindings or a protocol's implicit list of choices.
export function configurableReasoningEfforts(api: ModelApi, declared: string[]) {
  const extended = api === 'openai-completions' || api === 'openai-responses';
  return [...new Set([
    ...protocolReasoningEfforts(api),
    ...(extended ? ['ultra', 'persistent'] : []),
    ...declared.filter((value) => validReasoningEffort(api, value)),
  ])];
}

// Only expose variants of the protocol selected for this model. A custom endpoint
// does not necessarily understand reasoning_effort, even when it streams text.
export function thinkingChoices(model: ModelOptions) {
  const mode =
    model.thinkingMode ??
    (model.disableThinking ? 'thinking-disabled' : model.reasoningEffort ? 'reasoning-effort' : 'default');
  switch (mode) {
    case 'thinking-enabled':
    case 'thinking-disabled':
    case 'enable-thinking':
    case 'disable-thinking':
      return ['enabled', 'disabled', 'provider'];
    case 'reasoning-effort':
      if (model.reasoningEffortLevels !== undefined) return [...model.reasoningEffortLevels];
      return [
        ...new Set([
          ...protocolReasoningEfforts(model.api),
          ...(model.reasoningEffort ? [model.reasoningEffort] : []),
        ]),
      ];
    default:
      return [];
  }
}
export function sessionMode<T extends ModelOptions>(model: T, choice?: string): T {
  if (!choice) return model;
  if (!thinkingChoices(model).includes(choice)) throw Error('该模型的思考参数已改变，请重新选择跟随模型。');
  const next = { ...model };
  delete next.disableThinking;
  delete next.reasoningEffort;
  if (model.thinkingMode === 'reasoning-effort' || model.reasoningEffort) {
    next.thinkingMode = 'reasoning-effort';
    next.reasoningEffort = choice;
  } else if (choice === 'provider') next.thinkingMode = 'default';
  else if (model.thinkingMode === 'enable-thinking' || model.thinkingMode === 'disable-thinking') {
    next.thinkingMode = choice === 'enabled' ? 'enable-thinking' : 'disable-thinking';
  } else next.thinkingMode = choice === 'enabled' ? 'thinking-enabled' : 'thinking-disabled';
  return next;
}
