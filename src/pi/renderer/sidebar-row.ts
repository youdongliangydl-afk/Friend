import type { Session, View } from '../shared';
import { toolName } from '../tool-labels';
import { canDragSession } from './session-drag';

/** Do not use the assistant, an assignment, a past grant or a temporary folder
 * as the working directory for a new independent Work session. */
export function newChatWorkspace(current?: Session) {
  return current && !current.temporary && canDragSession(current, false) ? current.workspace : undefined;
}

export function sidebarTime(updated: number, now: Date) {
  const time = new Date(updated);
  if (!Number.isFinite(+time)) return '';
  const day = (d: Date) => Date.UTC(d.getFullYear(), d.getMonth(), d.getDate());
  const days = (day(now) - day(time)) / 86400000;
  if (days === 0) {
    if (+now - updated < 60_000) return '现在';
    return [time.getHours(), time.getMinutes()].map(n => String(n).padStart(2, '0')).join(':');
  }
  if (days === 1) return '昨天';
  if (days > 1 && days < 7) return '周' + '日一二三四五六'[time.getDay()];
  return (time.getFullYear() === now.getFullYear() ? '' : time.getFullYear() + '/') +
    (time.getMonth() + 1) + '/' + time.getDate();
}

export function sidebarStatus(session: Session, current?: View) {
  const view = current?.session.id === session.id && current.session.workspace === session.workspace &&
    current.session.status === session.status && !current.hidePersonalActivity ? current : undefined;
  if (session.quota)
    return session.quota.state === 'waiting' ? '额度等待' :
      session.quota.state === 'confirm' ? '待确认继续' : '继续已暂停';
  switch (session.status) {
    case 'starting': return '正在启动';
    case 'interrupted': return '已中断';
    case 'failed': return '执行失败';
    case 'waiting': return session.workActivity ||
      (view?.pending.some(p => p.kind === 'approval') ? '等待批准' : '待确认');
    case 'running': {
      if (session.workActivity) return session.workActivity;
      if (view) {
        // No old plan, prior project or tool result can describe this step.
        for (let i = view.messages.length - 1; i >= 0; i--) {
          const msg = view.messages[i];
          if (msg.role === 'user' || msg.priorWorkspace) break;
          if (msg.running && msg.tool) return '正在' + toolName(msg.tool);
          if (msg.planSteps?.length && !msg.error) {
            const step = msg.planSteps.find(item => item.status === 'in_progress');
            if (step) return step.text;
            break;
          }
        }
      }
      return '正在执行';
    }
    default: return '';
  }
}
