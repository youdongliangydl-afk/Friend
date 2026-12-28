import { agentModelAvailable, type AgentProfile } from '../agent-profiles';
import { thinkingChoices } from '../session-thinking';
import type { Session, Settings, View } from '../shared';

// Pure rules for "which session may take a main Agent" and "which sessions a role may continue".
const statusNames: Record<Session['status'], string> = {
  idle: '就绪',
  starting: '正在启动',
  running: '正在执行',
  waiting: '等待你的回复',
  interrupted: '已中断',
  failed: '执行失败',
};

export function sessionStatusLabel(session: Session): string {
  return statusNames[session.status] ?? '未知';
}

export function agentUsable(settings: Settings, agent: AgentProfile): boolean {
  return settings.profiles.some(
    (profile) =>
      agentModelAvailable(profile) && !profile.unlocking &&
      (agent.profileId ? profile.id === agent.profileId : profile.active) &&
      (!agent.choice || thinkingChoices(profile).includes(agent.choice)),
  );
}

/** Only an ordinary session the user edits themselves can take a main Agent. */
export function roleAssignable(session: Session): boolean {
  return (
    session.kind === 'chat' &&
    !session.isChild &&
    !session.parentId &&
    !session.managed &&
    !session.takeover &&
    !session.projectDiagnosis &&
    !session.delegationRoot &&
    !session.privateAssignmentHistory &&
    !session.archived &&
    !session.taskId
  );
}

/** Why the picker is disabled right now, or undefined when the switch is allowed. */
export function roleBlockReason(session: Session, view?: View): string | undefined {
  if (!roleAssignable(session)) return '只有本人可编辑的普通会话可以指定主 Agent';
  if (!view || view.session.id !== session.id) return '会话状态未确认，暂时不能更换主 Agent';
  // Runtime state comes from the session view, which is fresher than the snapshot row.
  const live = view.session;
  if (live.status !== 'idle') return '会话正在执行或等待确认，结束后再更换主 Agent';
  if (view.unresolved?.length) return '还有待核实的操作，处理后再更换主 Agent';
  if (view.pending.length) return '有等待确认的审批，处理后再更换主 Agent';
  if (view.queue.length) return '有排队中的消息，发送或清空后再更换主 Agent';
  if (live.quota) return '额度等待中，恢复后再更换主 Agent';
  if (live.goal?.status === 'active') return '有进行中的目标，暂停或完成后再更换主 Agent';
  if (view.delta) return '正在生成回复，稍后再更换主 Agent';
  return undefined;
}

/**
 * Sessions this role answers for. `main` are independent ordinary sessions it
 * leads; `temporary` are one-off assignments that never make it a session's main Agent.
 */
export function roleSessions(
  sessions: Session[],
  agentId: string,
): { main: Session[]; temporary: Session[] } {
  const bound = sessions.filter((session) => session.agent?.id === agentId && !session.archived);
  const byRecency = (left: Session, right: Session) => right.updated - left.updated;
  return {
    main: bound.filter(roleAssignable).sort(byRecency),
    temporary: bound.filter((session) => !roleAssignable(session)).sort(byRecency),
  };
}
