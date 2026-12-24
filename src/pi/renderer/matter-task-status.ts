import type { IconName } from '../../renderer/Icons';
import type { Session, Task, View } from '../shared';
import { toolName } from '../tool-labels';
import { taskRecovery } from './assistant-desk';
import { planOf } from './progress';

type MatterTaskState = {
  label: string;
  icon: IconName;
  tone: 'attention' | 'working' | 'done' | 'idle';
  note?: string;
  action?: 'thread' | 'detail';
};

// Use the worker session for its live state, and the task for durable workflow state.
export function matterTaskState(task: Task, session?: Session): MatterTaskState {
  if (task.status === 'done') return { label: '已完成', icon: 'check', tone: 'done' };
  if (task.status === 'cancelled') return { label: '已取消', icon: 'archive', tone: 'idle' };
  if (task.takeover || session?.takeover) return { label: '你已接管', icon: 'hand', tone: 'idle' };
  const question = task.pending.find((pending) => pending.kind === 'question');
  if (question)
    return { label: '待回答', icon: 'chat', tone: 'attention', note: question.title, action: 'thread' };
  if (task.pending.some((pending) => pending.kind === 'approval'))
    return { label: '待批准', icon: 'shield', tone: 'attention', action: 'thread' };
  const recovery = taskRecovery(task, session);
  if (recovery && (task.status !== 'stopped' || !!session?.quota)) {
    return {
      label: recovery.label,
      icon: session?.quota ? 'schedule' : 'history',
      tone: 'attention',
      note: recovery.next,
      action: recovery.operation === 'reviewAgain' || recovery.operation === 'retry' ? 'detail' : 'thread',
    };
  }
  if (task.reviewInterrupted)
    return { label: '核验中断', icon: 'history', tone: 'attention', action: 'detail' };
  if (task.needsVerification) return { label: '待核对', icon: 'shield', tone: 'attention', action: 'thread' };
  if (task.status === 'review') return { label: '待核验', icon: 'shield', tone: 'working' };
  if (task.status === 'waiting' || session?.status === 'waiting')
    return { label: '待你处理', icon: 'chat', tone: 'attention', action: 'thread' };
  if (task.status === 'failed' || (task.status === 'running' && session?.status === 'failed'))
    return { label: '执行失败', icon: 'history', tone: 'attention', action: 'detail' };
  if (task.status === 'missed')
    return { label: '错过执行', icon: 'history', tone: 'attention', action: 'detail' };
  if (task.status === 'stopped')
    return { label: '已停止', icon: 'history', tone: 'idle', note: recovery?.next, action: 'detail' };
  if (task.status === 'paused') return { label: '已暂停', icon: 'hand', tone: 'idle' };
  if (task.status === 'scheduled') return { label: '待计划执行', icon: 'schedule', tone: 'idle' };
  if (session?.status === 'starting') return { label: '正在启动', icon: 'goal', tone: 'working' };
  if (session?.status === 'idle') return { label: '等待执行', icon: 'schedule', tone: 'idle' };
  return { label: '执行中', icon: 'goal', tone: 'working' };
}

export function matterLiveProgress(view: View, since?: number): string | undefined {
  // Previous runs' plans/actions cannot describe the current request. Never show raw message/tool arguments.
  const start = view.messages.findLastIndex((message) => message.role === 'user');
  if (start < 0 || (since !== undefined && view.messages[start].at < since)) return;
  const messages = view.messages.slice(start + 1);
  const plan = planOf(
    messages.findLast((message) => !message.error && !message.running && !!message.planSteps?.length),
  );
  const current = plan.find((step) => step.status === 'in_progress');
  if (current)
    return `计划 ${plan.filter((step) => step.status === 'completed').length}/${plan.length} · ${current.text}`;
  const tool = messages.findLast((message) => message.role === 'tool' && message.tool !== 'update_plan');
  if (tool)
    return `${tool.running ? '正在执行' : tool.error ? '最近操作失败' : '最近操作'} · ${toolName(tool.tool)}`;
  if (plan.length) return `计划 ${plan.filter((step) => step.status === 'completed').length}/${plan.length}`;
}
