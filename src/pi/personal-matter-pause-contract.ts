import type { MatterControlPhase } from './matter-control';

export type PersonalMatterPauseTarget = {
  kind: 'matter' | 'watch' | 'invitation';
  id: string;
};

export type PersonalMatterPauseCommand = { op: 'matterPause'; target: PersonalMatterPauseTarget } & (
  { action: 'pause' | 'preview' | 'continue' | 'keep' } |
  { action: 'resume'; ticket: string; steps: string[] }
);

export type PersonalMatterStepState =
  'running' | 'stopping' | 'paused' | 'ready' | 'continued' | 'completed' |
  'released' | 'cancelled' | 'authorization' | 'expired' | 'offline' | 'blocked' | 'unknown' | 'submitted';

export type PersonalMatterPauseView = {
  target: PersonalMatterPauseTarget;
  related: PersonalMatterPauseTarget[];
  title: string;
  phase: 'pausing' | 'paused' | 'partial' | 'resumed' | 'closed';
  steps: { id: string; label: string; state: PersonalMatterStepState }[];
  review?: { ticket: string; expires: number };
};

export type LegacyMatterPauseState = {
  title: string;
  phase: MatterControlPhase;
  version: number;
  work: 'running' | 'stopping' | 'paused' | 'pending' | 'finished' | 'none';
  canResume: boolean;
  foreground: 'active' | 'released' | 'none';
};

const prefix = /^(?:请你?|帮我|麻烦(?:你)?|可以先)\s*/u;
const end = /[\s,，。.!！]+$/u;

/** Only an explicit whole-matter instruction can bypass the ordinary turn. */
export function personalMatterPauseIntent(input: string): 'pause' | 'preview' | undefined {
  const text = input.normalize('NFKC').trim().replace(/^【语音转写】\s*/u, '')
    .replace(end, '').replace(prefix, '').replace(/\s+/gu, '');
  const matter = '(?:把)?(?:(?:当前|这个|这件|这一件|这次|这桩|刚才那件)(?:事(?:项)?|邀约|安排|交办)?|整(?:个|件)(?:事(?:项)?|邀约|安排))';
  if (new RegExp('^(?:' + matter + '(?:请|就)?(?:先)?(?:暂停|暂缓|停一?下)|(?:先)?(?:暂停|暂缓|停一?下)' + matter + ')(?:吧|一下)?$', 'u').test(text))
    return 'pause';
  if (new RegExp('^(?:' + matter + '(?:请|就)?(?:先)?(?:继续|恢复)|(?:先)?(?:继续|恢复)' + matter + ')(?:吧|一下|跟进)?$', 'u').test(text))
    return 'preview';
}

export function samePersonalMatterTarget(left: PersonalMatterPauseTarget, right: PersonalMatterPauseTarget) {
  return left.kind === right.kind && left.id === right.id;
}
