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
  if (!check) return '没有找到测试记录';
  if (check.status === 'current') return '当前版本的这项测试已通过';
  if (check.status === 'failed') return '当前版本测过了，未通过';
  if (check.status === 'stale') return '文件有改动，未找到这版的测试记录';
  return '无法确认这版是否测过';
}
