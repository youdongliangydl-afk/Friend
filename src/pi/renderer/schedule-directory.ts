import type { ChatScheduleView } from '../chat-schedule';
import type { Snapshot, Session } from '../shared';

interface Plan {
  session: Session;
  schedule: ChatScheduleView;
  issue?: string;
}

function problem(schedule: ChatScheduleView, session: Session) {
  if (schedule.running && session.status === 'waiting') return '等待确认';
  if (schedule.missedCount) return `错过 ${schedule.missedCount} 次，请核对是否补跑`;
  const last = schedule.runs.find(run => run.status !== 'missed');
  if (last?.status === 'failed' || last?.status === 'interrupted')
    return (last.status === 'failed' ? '上次失败' : '上次中断') + (last.summary ? ' · ' + last.summary : '');
}

/** Only ordinary Work chats can own a schedule. A finished one-shot is not a paused plan. */
export function scheduleDirectory({ sessions, chatSchedules }: Pick<Snapshot, 'sessions' | 'chatSchedules'>) {
  const byId = new Map(chatSchedules?.map(schedule => [schedule.sessionId, schedule]));
  const available: Session[] = [];
  const groups: Record<'attention' | 'active' | 'paused' | 'ended', Plan[]> = {
    attention: [], active: [], paused: [], ended: [],
  };
  for (const session of sessions) {
    if (session.kind !== 'chat' || session.archived || session.taskId || session.isChild) continue;
    const schedule = byId.get(session.id);
    if (!schedule) {
      available.push(session);
      continue;
    }
    const issue = problem(schedule, session);
    const group = schedule.paused ? 'paused' : issue ? 'attention'
      : schedule.enabled || schedule.running ? 'active' : 'ended';
    groups[group].push({ session, schedule, issue });
  }
  for (const group of [groups.attention, groups.active])
    group.sort((a, b) => (a.schedule.next ?? Infinity) - (b.schedule.next ?? Infinity));
  return { ...groups, available };
}
