import type { Pending, Settings } from './shared';

export type QuestionMode = 'ask' | 'auto';

export function questionMode(settings: Settings['desktop']): QuestionMode {
  return settings?.questionMode === 'auto' ? 'auto' : 'ask';
}

export function questionPolicy(request: Pending, mode: QuestionMode, eligible: boolean) {
  const recommendation = request.recommendedOption;
  if (
    mode !== 'auto' ||
    !eligible ||
    request.automaticAnswerAllowed !== true ||
    request.kind !== 'question' ||
    request.tool !== 'ask_user' ||
    request.risk !== undefined ||
    !recommendation?.trim() ||
    !request.options?.includes(recommendation) ||
    request.options.filter((option) => option === recommendation).length !== 1
  )
    return;
  return { mode: 'auto' as const, waitMs: 10_000, recommendation };
}
