import type { WorkCheckResult } from './work-check-contract';

export type WorkLookupTarget = { project: string; worktree: string; subject: string };
type Prompt = { token: string };

export type WorkLookupCard =
  | ({ state: 'choose'; choices: (WorkLookupTarget & { choice: string })[] } & Prompt)
  | ({ state: 'permit'; target: WorkLookupTarget; file: string; viewport?: [number, number] } & Prompt)
  | ({ state: 'reading'; target: WorkLookupTarget } & Prompt)
  | { state: 'result'; target: WorkLookupTarget; check: WorkCheckResult | null }
  | ({ state: 'expired'; reselect: boolean } & Prompt)
  | { state: 'missing' | 'cancelled' }
  | ({ state: 'watchPermit'; target: WorkLookupTarget; until: number } & Prompt)
  | { state: 'watchResult'; target: WorkLookupTarget; passedAt?: number; until: number };

export type WorkLookupAction =
  | { op: 'choose'; token: string; choice: string }
  | { op: 'permit' | 'cancel' | 'reselect' | 'simulate'; token: string };

export function workLookupResultText(check: WorkCheckResult | null) {
  if (!check) return '无测试记录';
  if (check.status === 'current') return '当前版已通过';
  if (check.status === 'failed') return '当前版未通过';
  if (check.status === 'stale') return '文件已改动 · 当前版无记录';
  return '当前版测试未知';
}
