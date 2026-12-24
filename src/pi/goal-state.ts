import { randomUUID } from 'node:crypto';
import type { HostExtension } from './host';
import type { Pending, Session, SessionGoal } from './shared';
import { goalCheckpointSummary } from './goal-progress';
import { toolCallSignature } from './round-budget';

export function ordinaryGoal(s: Session, extension: HostExtension) {
  return (
    s.kind === 'chat' &&
    s.workMode === 'goal' &&
    !s.archived &&
    !s.taskId &&
    !s.takeover &&
    !s.isChild &&
    !s.managed &&
    !extension.managed?.(s) &&
    !extension.isDelegatedChild?.(s)
  );
}

function objective(value: unknown) {
  if (typeof value !== 'string' || !value.trim() || value.length > 180000 || value.includes('\0'))
    throw Error('请填写目标，最多 180000 字符。');
  return value.trim();
}

export function newGoal(text: unknown): SessionGoal {
  return {
    version: randomUUID(),
    objective: objective(text),
    status: 'active',
    attempts: 0,
    updated: Date.now(),
  };
}

export function pauseGoal(s: Session, reason: string) {
  if (s.goal?.status === 'active')
    s.goal = {
      ...s.goal,
      status: 'paused',
      reason: reason + goalCheckpointSummary(s.goal),
      version: randomUUID(),
      updated: Date.now(),
    };
}

// A fresh approval ID or a restarted worker must not make a repeated action look new.
export function goalActionKey(s: Session, request: Pending) {
  if (s.workMode !== 'goal' || !s.goal || request.kind !== 'approval' || !request.tool) return;
  let detail: unknown = request.detail;
  if (request.tool === 'mcp_call') {
    try {
      detail = JSON.parse(request.detail);
    } catch {
      // Preserve the raw request identity if the provider didn't return JSON.
    }
  }
  const action = request.tool === 'start_job' ? 'run_shell' : request.tool;
  return toolCallSignature(action, [request.target, detail, request.before, request.after]);
}
