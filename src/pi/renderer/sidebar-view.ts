import type { Session, Task } from '../shared';

export const sidebarKey = 'friend-pi-sidebar-v1';
export const choices = {
  display: { project: '按项目展示', task: '按任务展示' },
  sort: { updated: '最近更新时间', manual: '手动' },
  type: { all: '全部', project: '项目会话', temp: '临时会话', scheduled: '定时任务', pinned: '已置顶' },
  status: {
    all: '全部',
    unread: '未读',
    pending: '待处理',
    running: '进行中',
    finished: '已结束',
    error: '失败或中断',
  },
  time: { all: '全部', today: '今天', week: '近 7 天', month: '近 30 天' },
  agent: { all: '全部', chat: '普通会话', managed: '助理任务', child: '子任务' },
} as const;
export type Section = keyof typeof choices;
export type SidebarView = { [K in Section]: keyof (typeof choices)[K] } & { order: string[] };
export const defaults: SidebarView = {
  display: 'project',
  sort: 'updated',
  type: 'all',
  status: 'all',
  time: 'all',
  agent: 'all',
  order: [],
};
export const sections = Object.keys(choices) as Section[];

export function parseView(value: unknown): SidebarView {
  const view = { ...defaults };
  if (!value || typeof value !== 'object') return view;
  const saved = value as Record<string, unknown>;
  for (const key of sections) {
    const choice = saved[key];
    if (typeof choice === 'string' && Object.hasOwn(choices[key], choice))
      Object.assign(view, { [key]: choice });
  }
  if (Array.isArray(saved.order))
    view.order = [...new Set(saved.order.filter((key) => typeof key === 'string'))];
  return view;
}

export function listFilters(view: SidebarView) {
  return [
    choices.type[view.type],
    choices.status[view.status],
    choices.time[view.time],
    choices.agent[view.agent],
  ].filter((title) => title !== '全部');
}

export function cutoff(time: SidebarView['time'], now = new Date()) {
  if (time === 'all') return 0;
  const start = new Date(now);
  start.setHours(0, 0, 0, 0);
  start.setDate(start.getDate() - { today: 0, week: 6, month: 29 }[time]);
  return start.getTime();
}

export function matchesView(
  view: SidebarView,
  s: Session,
  info: {
    since: number;
    task?: Task;
    scheduled: boolean;
    unread: boolean;
    pending: boolean;
  },
) {
  if (s.updated < info.since) return false;
  const agent = s.isChild ? 'child' : info.task || s.taskId || s.kind === 'task' ? 'managed' : 'chat';
  if (view.agent !== 'all' && view.agent !== agent) return false;
  if (
    (view.type === 'temp' && !s.temporary) ||
    (view.type === 'project' && s.temporary) ||
    (view.type === 'scheduled' && !info.scheduled) ||
    (view.type === 'pinned' && !s.pinned)
  )
    return false;
  const status = info.task?.sessionId === s.id ? info.task.status : undefined;
  switch (view.status) {
    case 'pending':
      return info.pending;
    case 'unread':
      return info.unread;
    case 'running':
      return s.status === 'starting' || s.status === 'running' || status === 'running';
    case 'error':
      return (
        s.status === 'failed' ||
        s.status === 'interrupted' ||
        status === 'failed' ||
        status === 'missed' ||
        status === 'stopped'
      );
    case 'finished':
      return s.status === 'idle' && (status ? status === 'done' || status === 'cancelled' : !!s.lastReplyId);
    default:
      return true;
  }
}

export function orderedProjects(
  projects: Map<string, Session[]>,
  view: SidebarView,
  recent: Map<string, number>,
) {
  const result = [...projects.entries()];
  if (view.sort === 'manual') {
    const rank = new Map(view.order.map((key, i) => [key, i]));
    result.sort(([a], [b]) => (rank.get(a) ?? rank.size) - (rank.get(b) ?? rank.size));
  } else result.sort(([a], [b]) => (recent.get(b) ?? 0) - (recent.get(a) ?? 0));
  return result;
}

export function reorder(keys: string[], from: string, to: string) {
  const next = keys.slice(),
    start = keys.indexOf(from),
    end = keys.indexOf(to);
  if (start >= 0 && end >= 0 && start !== end) next.splice(end, 0, ...next.splice(start, 1));
  return next;
}
